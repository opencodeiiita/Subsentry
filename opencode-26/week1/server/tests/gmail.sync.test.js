import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import app from '../src/app.js';
import { encryptToken } from '../src/config/gmail.config.js';
import * as gmailConfig from '../src/config/gmail.config.js';
import { GmailToken } from '../src/models/GmailToken.js';
import { SubscriptionCandidate } from '../src/models/SubscriptionCandidate.js';
import {
    buildSearchQuery,
    fetchTransactionalEmails,
    withRetry,
} from '../src/services/emailFetcher.js';
import { startDb, stopDb } from './helpers/testDb.js';

vi.mock('../src/config/gmail.config.js', async (importOriginal) => ({
    ...(await importOriginal()),
    searchEmails: vi.fn(),
    getEmailMetadata: vi.fn(),
    refreshAccessToken: vi.fn(),
}));

const USER_A = 'user_sync_alice';
const tokens = {};

beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(publicKey));
    vi.stubEnv('CLERK_SECRET_KEY', undefined);
    vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
    vi.stubEnv('CLERK_CLOCK_SKEW_MS', '5000');
    vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'ab'.repeat(32));
    vi.stubEnv('TOKEN_ENCRYPTION_KEY_PREVIOUS', undefined);

    await startDb();
    await SubscriptionCandidate.syncIndexes();

    const nowSec = Math.floor(Date.now() / 1000);
    tokens[USER_A] = await new SignJWT({ azp: 'http://localhost:3000' })
        .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
        .setIssuer('https://clerk.example.com')
        .setSubject(USER_A)
        .setIssuedAt(nowSec - 60)
        .setExpirationTime(nowSec + 600)
        .sign(privateKey);
}, 120_000);

afterAll(async () => {
    vi.unstubAllEnvs();
    await stopDb();
});

beforeEach(async () => {
    vi.clearAllMocks();
    await Promise.all([
        GmailToken.deleteMany({}),
        SubscriptionCandidate.deleteMany({}),
    ]);

    await GmailToken.create({
        userId: USER_A,
        email: 'alice@example.com',
        accessToken: encryptToken('access-token-alice'),
        refreshToken: encryptToken('refresh-token-alice'),
        expiresAt: new Date(Date.now() + 3_600_000),
    });
});

function emailMeta(messageId, { vendor = 'Netflix', amount = '$15.99', subject = 'Your Netflix receipt' } = {}) {
    return {
        messageId,
        threadId: `thread-${messageId}`,
        subject,
        sender: `${vendor} <billing@${vendor.toLowerCase()}.com>`,
        timestamp: new Date('2026-12-15T10:00:00.000Z').toISOString(),
        snippet: `Monthly subscription payment of ${amount}`,
    };
}

describe('emailFetcher query builder and bounded exponential backoff', () => {
    it('builds Gmail search queries with daysBack lookback window', () => {
        const defaultQ = buildSearchQuery(['invoice', 'receipt']);
        expect(defaultQ).toBe('(invoice) OR (receipt)');

        const boundedQ = buildSearchQuery(['invoice', 'receipt'], { daysBack: 90 });
        expect(boundedQ).toBe('((invoice) OR (receipt)) newer_than:90d');
    });

    it('retries transient 429 and 5xx responses with bounded exponential backoff', async () => {
        const delays = [];
        let attempts = 0;

        const result = await withRetry(
            async () => {
                attempts += 1;
                if (attempts === 1) throw Object.assign(new Error('Too Many Requests'), { code: 429 });
                if (attempts === 2) throw Object.assign(new Error('Backend Error'), { status: 503 });
                return 'ok';
            },
            {
                maxRetries: 3,
                baseDelayMs: 100,
                maxDelayMs: 300,
                sleep: async (ms) => {
                    delays.push(ms);
                },
            }
        );

        expect(result).toBe('ok');
        expect(attempts).toBe(3);
        expect(delays).toEqual([100, 200]);
    });

    it('does not retry non-transient 401/invalid_grant errors', async () => {
        const delays = [];
        let attempts = 0;

        await expect(
            withRetry(
                async () => {
                    attempts += 1;
                    throw Object.assign(new Error('invalid_grant: Token has been expired or revoked.'), {
                        status: 400,
                    });
                },
                {
                    maxRetries: 3,
                    baseDelayMs: 100,
                    sleep: async (ms) => delays.push(ms),
                }
            )
        ).rejects.toThrow('invalid_grant');

        expect(attempts).toBe(1);
        expect(delays).toHaveLength(0);
    });
});

describe('GET & POST /api/gmail/sync incremental scanning and deduplication', () => {
    it('passes daysBack, pageToken, and maxResults, paginates cleanly, and skips duplicates on overlapping rescans', async () => {
        gmailConfig.searchEmails
            .mockResolvedValueOnce({
                messages: [{ id: 'msg-1' }, { id: 'msg-2' }],
                nextPageToken: 'cursor-page-2',
                resultSizeEstimate: 4,
            })
            .mockResolvedValueOnce({
                messages: [{ id: 'msg-2' }, { id: 'msg-3' }],
                nextPageToken: null,
                resultSizeEstimate: 4,
            });

        gmailConfig.getEmailMetadata.mockImplementation(async (_token, id) => {
            if (id === 'msg-1') return emailMeta('msg-1', { vendor: 'Netflix', amount: '$15.99', subject: 'Netflix receipt' });
            if (id === 'msg-2') return emailMeta('msg-2', { vendor: 'Spotify', amount: '$9.99', subject: 'Spotify payment receipt' });
            return emailMeta('msg-3', { vendor: 'Notion', amount: '$10.00', subject: 'Notion invoice' });
        });

        // Page 1 via POST /api/gmail/sync (90 daysBack, maxResults 2)
        const page1Res = await request(app)
            .post('/api/gmail/sync')
            .set('Authorization', `Bearer ${tokens[USER_A]}`)
            .send({ daysBack: 90, maxResults: 2 });

        expect(page1Res.status).toBe(200);
        expect(page1Res.body).toMatchObject({
            success: true,
            daysBack: 90,
            maxResults: 2,
            nextPageToken: 'cursor-page-2',
            totalEstimate: 4,
            scannedCount: 2,
            newCandidatesCount: 2,
            skippedDuplicatesCount: 0,
        });
        expect(gmailConfig.searchEmails.mock.calls[0][1]).toContain('newer_than:90d');
        expect(gmailConfig.searchEmails.mock.calls[0][2]).toBe(2);
        expect(gmailConfig.searchEmails.mock.calls[0][3]).toBeNull();

        // Page 2 via GET /api/gmail/sync with cursor & overlapping msg-2 (365 days)
        const page2Res = await request(app)
            .get('/api/gmail/sync')
            .query({ daysBack: 365, pageToken: 'cursor-page-2', maxResults: 2 })
            .set('Authorization', `Bearer ${tokens[USER_A]}`);

        expect(page2Res.status).toBe(200);
        expect(page2Res.body).toMatchObject({
            success: true,
            daysBack: 365,
            nextPageToken: null,
            scannedCount: 2,
            newCandidatesCount: 1, // msg-3 only; msg-2 skipped safely
            skippedDuplicatesCount: 1,
        });
        expect(gmailConfig.searchEmails.mock.calls[1][1]).toContain('newer_than:365d');
        expect(gmailConfig.searchEmails.mock.calls[1][3]).toBe('cursor-page-2');
        expect(await SubscriptionCandidate.countDocuments({ userId: USER_A })).toBe(3);
    });

    it('rejects invalid daysBack values with 400', async () => {
        const res = await request(app)
            .get('/api/gmail/sync?daysBack=0')
            .set('Authorization', `Bearer ${tokens[USER_A]}`);

        expect(res.status).toBe(400);
        expect(res.body.code).toBe('INVALID_DAYS_BACK');
    });

    it('clears stored token and returns 401 reconnectRequired when OAuth token is revoked', async () => {
        await GmailToken.updateOne({ userId: USER_A }, { $set: { expiresAt: new Date(0) } });
        gmailConfig.refreshAccessToken.mockRejectedValueOnce(
            Object.assign(new Error('invalid_grant: Token has been expired or revoked.'), { status: 400 })
        );

        const syncRes = await request(app)
            .post('/api/gmail/sync')
            .set('Authorization', `Bearer ${tokens[USER_A]}`)
            .send({ daysBack: 30 });

        expect(syncRes.status).toBe(401);
        expect(syncRes.body).toMatchObject({
            success: false,
            code: 'GMAIL_TOKEN_REVOKED',
            reconnectRequired: true,
        });
        expect(await GmailToken.findOne({ userId: USER_A })).toBeNull();

        const statusRes = await request(app)
            .get('/api/gmail/status')
            .set('Authorization', `Bearer ${tokens[USER_A]}`);
        expect(statusRes.status).toBe(200);
        expect(statusRes.body.connected).toBe(false);
    });

    it('returns 429 cleanly after bounded retries are exhausted on Gmail rate limit', async () => {
        const rateLimitError = Object.assign(new Error('Rate Limit Exceeded'), { code: 429 });
        gmailConfig.searchEmails.mockRejectedValue(rateLimitError);

        await expect(
            fetchTransactionalEmails(USER_A, {
                daysBack: 30,
                retryOptions: { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 2, sleep: async () => {} },
            })
        ).rejects.toMatchObject({
            status: 429,
            code: 'GMAIL_RATE_LIMITED',
        });
        expect(gmailConfig.searchEmails).toHaveBeenCalledTimes(3);
    });
});
