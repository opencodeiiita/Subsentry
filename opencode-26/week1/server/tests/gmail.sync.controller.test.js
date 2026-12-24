import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    GmailToken: {
        findOne: vi.fn(),
        updateOne: vi.fn(),
        findOneAndUpdate: vi.fn(),
        deleteOne: vi.fn(),
    },
    OAuthState: { create: vi.fn(), findOneAndDelete: vi.fn() },
    SubscriptionCandidate: { find: vi.fn() },
    gmailConfig: {
        generateAuthUrl: vi.fn(),
        exchangeCodeForTokens: vi.fn(),
        getUserEmail: vi.fn(),
        refreshAccessToken: vi.fn(),
        encryptToken: vi.fn((value) => `enc:${value}`),
        decryptToken: vi.fn((value) => String(value).replace(/^enc:/, '')),
        generateState: vi.fn(() => 'state'),
        searchEmails: vi.fn(),
        getEmailMetadata: vi.fn(),
        reencryptIfNeeded: vi.fn((value) => ({
            plaintext: String(value).replace(/^enc:/, ''),
            encryptedToken: value,
            rotated: false,
        })),
    },
    parseEmails: vi.fn(),
    parseAndGroupByService: vi.fn(),
    saveCandidates: vi.fn(),
    saveEmailSubscriptions: vi.fn(),
    approveCandidate: vi.fn(),
    listCandidates: vi.fn(),
    rejectCandidate: vi.fn(),
    CandidateReviewError: class CandidateReviewError extends Error {
        constructor(status, message, details = {}) {
            super(message);
            this.status = status;
            this.details = details;
        }
    },
}));

vi.mock('../src/models/GmailToken.js', () => ({ GmailToken: mocks.GmailToken }));
vi.mock('../src/models/OAuthState.js', () => ({
    OAuthState: mocks.OAuthState,
    OAUTH_STATE_TTL_MS: 10 * 60 * 1000,
}));
vi.mock('../src/models/SubscriptionCandidate.js', () => ({
    SubscriptionCandidate: mocks.SubscriptionCandidate,
}));
vi.mock('../src/config/gmail.config.js', () => mocks.gmailConfig);
vi.mock('../src/services/emailParser.js', () => ({
    parseEmails: mocks.parseEmails,
    parseAndGroupByService: mocks.parseAndGroupByService,
}));
vi.mock('../src/services/subscriptionSaver.js', () => ({
    approveCandidate: mocks.approveCandidate,
    CandidateReviewError: mocks.CandidateReviewError,
    listCandidates: mocks.listCandidates,
    rejectCandidate: mocks.rejectCandidate,
    saveEmailSubscriptions: mocks.saveEmailSubscriptions,
    saveCandidates: mocks.saveCandidates,
}));

import { getStatus, syncGmail } from '../src/controllers/gmail.controller.js';

const makeToken = (overrides = {}) => ({
    userId: 'user_alice',
    email: 'alice@example.test',
    status: 'CONNECTED',
    accessToken: 'enc:access-token',
    refreshToken: 'enc:refresh-token',
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    connectedAt: new Date(),
    save: vi.fn(async () => {}),
    isModified: vi.fn(() => false),
    ...overrides,
});

function createApp() {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        const user = req.headers['x-test-user'];
        if (user) req.user = { id: String(user) };
        next();
    });
    app.get('/api/gmail/sync', syncGmail);
    app.post('/api/gmail/sync', syncGmail);
    app.get('/api/gmail/status', getStatus);
    return app;
}

beforeEach(() => {
    vi.clearAllMocks();
    mocks.GmailToken.findOne.mockResolvedValue(makeToken());
    mocks.GmailToken.updateOne.mockResolvedValue({ acknowledged: true });
    mocks.SubscriptionCandidate.find.mockImplementation(() => ({
        select: () => ({ lean: async () => [] }),
    }));
    mocks.gmailConfig.searchEmails.mockResolvedValue({
        messages: [{ id: 'm1' }, { id: 'm2' }],
        nextPageToken: 'next-token',
        resultSizeEstimate: 12,
    });
    mocks.gmailConfig.getEmailMetadata.mockImplementation(async (_token, id) => ({
        messageId: id,
        subject: `Invoice ${id}`,
        sender: 'billing@netflix.com',
        timestamp: '2026-01-01T00:00:00.000Z',
    }));
    mocks.parseEmails.mockImplementation((emails) => emails.map((email) => ({
        messageId: email.messageId,
        parsed: true,
        vendorName: 'Netflix',
        rawVendor: email.sender,
        vendorIcon: 'netflix',
        confidenceScore: 88,
        signals: ['receipt'],
        extractedData: {
            amount: 12,
            currency: 'USD',
            billingCycle: 'monthly',
            renewalDate: new Date('2026-01-01T00:00:00.000Z'),
            transactionTypes: ['receipt'],
        },
        originalSubject: email.subject,
        originalSender: email.sender,
        emailTimestamp: email.timestamp,
    })));
    mocks.saveCandidates.mockResolvedValue({
        saved: 2,
        skipped: 0,
        errors: 0,
        lowConfidence: 0,
        details: [],
    });
});

afterEach(() => {
    vi.unstubAllEnvs();
});

describe('GET/POST /api/gmail/sync', () => {
    it('accepts POST controls and returns pagination/progress metadata', async () => {
        const res = await request(createApp())
            .post('/api/gmail/sync')
            .set('x-test-user', 'user_alice')
            .send({ daysBack: 180, pageToken: 'page-2', maxResults: 25 })
            .expect(200);

        expect(mocks.gmailConfig.searchEmails).toHaveBeenCalledTimes(1);
        const [accessToken, query, maxResults, pageToken] =
            mocks.gmailConfig.searchEmails.mock.calls[0];
        expect(accessToken).toBe('access-token');
        expect(query).toContain('newer_than:180d');
        expect(maxResults).toBe(25);
        expect(pageToken).toBe('page-2');
        expect(res.body).toMatchObject({
            success: true,
            daysBack: 180,
            maxResults: 25,
            pageToken: 'page-2',
            nextPageToken: 'next-token',
            hasMore: true,
            scannedCount: 2,
            newCandidatesCount: 2,
            skippedDuplicatesCount: 0,
            totalEstimate: 12,
        });
        expect(mocks.saveCandidates).toHaveBeenCalledTimes(1);
    });

    it('accepts GET query controls for date range and cursor pagination', async () => {
        const res = await request(createApp())
            .get('/api/gmail/sync')
            .set('x-test-user', 'user_alice')
            .query({ daysBack: '365', pageToken: 'cursor-a', maxResults: '10' })
            .expect(200);

        expect(mocks.gmailConfig.searchEmails.mock.calls[0][1]).toContain('newer_than:365d');
        expect(mocks.gmailConfig.searchEmails.mock.calls[0][2]).toBe(10);
        expect(mocks.gmailConfig.searchEmails.mock.calls[0][3]).toBe('cursor-a');
        expect(res.body).toMatchObject({
            success: true,
            daysBack: 365,
            maxResults: 10,
            pageToken: 'cursor-a',
            nextPageToken: 'next-token',
            scannedCount: 2,
            newCandidatesCount: 2,
        });
    });

    it('rejects invalid sync controls without calling Gmail', async () => {
        const res = await request(createApp())
            .get('/api/gmail/sync')
            .set('x-test-user', 'user_alice')
            .query({ daysBack: '0' })
            .expect(400);

        expect(res.body).toMatchObject({
            success: false,
            code: 'INVALID_SYNC_OPTIONS',
        });
        expect(mocks.gmailConfig.searchEmails).not.toHaveBeenCalled();
    });

    it('skips already-processed messageIds and reports duplicate counts', async () => {
        mocks.SubscriptionCandidate.find.mockImplementation(() => ({
            select: () => ({ lean: async () => [{ messageId: 'm1' }] }),
        }));
        mocks.saveCandidates.mockResolvedValue({
            saved: 1,
            skipped: 0,
            errors: 0,
            lowConfidence: 0,
            details: [],
        });

        const res = await request(createApp())
            .post('/api/gmail/sync')
            .set('x-test-user', 'user_alice')
            .send({ daysBack: 90 })
            .expect(200);

        expect(mocks.gmailConfig.getEmailMetadata).toHaveBeenCalledTimes(1);
        expect(mocks.gmailConfig.getEmailMetadata.mock.calls[0][1]).toBe('m2');
        expect(res.body).toMatchObject({
            scannedCount: 2,
            newCandidatesCount: 1,
            skippedDuplicatesCount: 1,
        });
    });

    it('returns a 401 reconnect state and marks the connection revoked on 401', async () => {
        mocks.gmailConfig.searchEmails.mockRejectedValue(
            Object.assign(new Error('Invalid Credentials'), { code: 401 })
        );
        mocks.gmailConfig.refreshAccessToken.mockRejectedValue(
            Object.assign(new Error('invalid_grant: Token has been expired or revoked.'), {
                status: 400,
            })
        );

        const res = await request(createApp())
            .post('/api/gmail/sync')
            .set('x-test-user', 'user_alice')
            .send({ daysBack: 90 })
            .expect(401);

        expect(res.body).toMatchObject({
            success: false,
            connected: false,
            needsReconnect: true,
            reconnectRequired: true,
            action: 'reconnect',
            code: 'GMAIL_REAUTH_REQUIRED',
            status: 'REVOKED',
        });
        expect(res.body.error).toMatch(/reconnect/i);
        expect(mocks.GmailToken.updateOne).toHaveBeenCalledWith(
            { userId: 'user_alice' },
            { $set: expect.objectContaining({ status: 'REVOKED' }) }
        );
        expect(mocks.saveCandidates).not.toHaveBeenCalled();
    });

    it('reports a revoked connection through /api/gmail/status', async () => {
        mocks.GmailToken.findOne.mockResolvedValue(makeToken({ status: 'REVOKED' }));

        const res = await request(createApp())
            .get('/api/gmail/status')
            .set('x-test-user', 'user_alice')
            .expect(200);

        expect(res.body).toMatchObject({
            success: true,
            connected: false,
            status: 'REVOKED',
            needsReconnect: true,
            reconnectRequired: true,
            action: 'reconnect',
            code: 'GMAIL_REAUTH_REQUIRED',
        });
    });

    it('returns 429 after bounded retries are exhausted', async () => {
        vi.stubEnv('GMAIL_RETRY_BASE_MS', '1');
        vi.stubEnv('GMAIL_RETRY_MAX_DELAY_MS', '2');
        mocks.gmailConfig.searchEmails.mockRejectedValue(
            Object.assign(new Error('Rate limit exceeded'), { code: 429 })
        );

        const res = await request(createApp())
            .get('/api/gmail/sync')
            .set('x-test-user', 'user_alice')
            .expect(429);

        expect(res.body).toMatchObject({
            success: false,
            code: 'GMAIL_RATE_LIMITED',
        });
        expect(mocks.gmailConfig.searchEmails).toHaveBeenCalledTimes(4);
    });
});
