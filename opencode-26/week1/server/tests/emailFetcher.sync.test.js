import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    GmailToken: { findOne: vi.fn(), updateOne: vi.fn(), findOneAndUpdate: vi.fn() },
    SubscriptionCandidate: { find: vi.fn() },
    gmailConfig: {
        searchEmails: vi.fn(),
        getEmailMetadata: vi.fn(),
        refreshAccessToken: vi.fn(),
        encryptToken: vi.fn((value) => `enc:${value}`),
        reencryptIfNeeded: vi.fn((value) => ({
            plaintext: String(value).replace(/^enc:/, ''),
            encryptedToken: value,
            rotated: false,
        })),
    },
}));

vi.mock('../src/models/GmailToken.js', () => ({ GmailToken: mocks.GmailToken }));
vi.mock('../src/models/SubscriptionCandidate.js', () => ({
    SubscriptionCandidate: mocks.SubscriptionCandidate,
}));
vi.mock('../src/config/gmail.config.js', () => mocks.gmailConfig);

import {
    buildSearchQuery,
    fetchTransactionalEmails,
    GmailServiceError,
    normalizeDaysBack,
    SUBSCRIPTION_KEYWORDS,
} from '../src/services/emailFetcher.js';

const userId = 'user_123';

const makeToken = (overrides = {}) => ({
    userId,
    email: 'user@example.test',
    status: 'CONNECTED',
    accessToken: 'enc:access-token',
    refreshToken: 'enc:refresh-token',
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    connectedAt: new Date(),
    save: vi.fn(async () => {}),
    isModified: vi.fn(() => false),
    ...overrides,
});

const mockExistingCandidates = (messageIds = []) => {
    mocks.SubscriptionCandidate.find.mockImplementation(() => ({
        select: () => ({
            lean: async () => messageIds.map((messageId) => ({ messageId })),
        }),
    }));
};

beforeEach(() => {
    vi.clearAllMocks();
    mocks.GmailToken.findOne.mockResolvedValue(makeToken());
    mocks.GmailToken.updateOne.mockResolvedValue({ acknowledged: true });
    mockExistingCandidates([]);
    mocks.gmailConfig.searchEmails.mockResolvedValue({
        messages: [{ id: 'm1' }, { id: 'm2' }],
        nextPageToken: 'cursor-next',
        resultSizeEstimate: 25,
    });
    mocks.gmailConfig.getEmailMetadata.mockImplementation(async (_token, id) => ({
        messageId: id,
        subject: `Subject ${id}`,
        sender: 'billing@example.test',
    }));
    mocks.gmailConfig.refreshAccessToken.mockResolvedValue({
        access_token: 'refreshed-access-token',
        expiry_date: Date.now() + 3600 * 1000,
    });
});

describe('fetchTransactionalEmails sync controls', () => {
    it('forwards daysBack, maxResults, and pageToken to Gmail search', async () => {
        const result = await fetchTransactionalEmails(userId, {
            daysBack: 30,
            pageToken: 'cursor-1',
            maxResults: 50,
        });

        expect(mocks.gmailConfig.searchEmails).toHaveBeenCalledTimes(1);
        expect(mocks.gmailConfig.searchEmails).toHaveBeenCalledWith(
            'access-token',
            buildSearchQuery(SUBSCRIPTION_KEYWORDS, 30),
            50,
            'cursor-1'
        );
        expect(mocks.gmailConfig.searchEmails.mock.calls[0][1]).toContain('newer_than:30d');
        expect(result).toMatchObject({
            nextPageToken: 'cursor-next',
            scannedCount: 2,
            skippedDuplicatesCount: 0,
            daysBack: 30,
            maxResults: 50,
            totalEstimate: 25,
        });
        expect(result.emails).toHaveLength(2);
    });

    it.each([30, 90, 180, 365])('supports a %i day lookback range', async (daysBack) => {
        mocks.gmailConfig.searchEmails.mockResolvedValue({
            messages: [],
            nextPageToken: null,
            resultSizeEstimate: 0,
        });

        const result = await fetchTransactionalEmails(userId, { daysBack, maxResults: 10 });

        expect(mocks.gmailConfig.searchEmails.mock.calls[0][1]).toContain(`newer_than:${daysBack}d`);
        expect(mocks.gmailConfig.searchEmails.mock.calls[0][2]).toBe(10);
        expect(result.daysBack).toBe(daysBack);
        expect(result.nextPageToken).toBeNull();
    });

    it('caps maxResults at 100 and rejects invalid daysBack', async () => {
        await fetchTransactionalEmails(userId, { daysBack: 90, maxResults: 500 });
        expect(mocks.gmailConfig.searchEmails.mock.calls[0][2]).toBe(100);

        await expect(fetchTransactionalEmails(userId, { daysBack: 0 })).rejects.toMatchObject({
            code: 'INVALID_SYNC_OPTIONS',
            status: 400,
        });
        expect(() => normalizeDaysBack('abc')).toThrow(GmailServiceError);
    });

    it('skips already-processed messageIds without refetching their metadata', async () => {
        mockExistingCandidates(['m1', 'm3']);
        mocks.gmailConfig.searchEmails.mockResolvedValue({
            messages: [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }, { id: 'm2' }],
            nextPageToken: 'next-page',
            resultSizeEstimate: 99,
        });

        const result = await fetchTransactionalEmails(userId, {
            skipProcessed: true,
            maxResults: 20,
        });

        expect(mocks.SubscriptionCandidate.find).toHaveBeenCalledWith({
            userId,
            messageId: { $in: ['m1', 'm2', 'm3'] },
        });
        expect(mocks.gmailConfig.getEmailMetadata).toHaveBeenCalledTimes(1);
        expect(mocks.gmailConfig.getEmailMetadata).toHaveBeenCalledWith('access-token', 'm2');
        expect(result.emails.map((email) => email.messageId)).toEqual(['m2']);
        expect(result.scannedCount).toBe(4);
        expect(result.skippedDuplicatesCount).toBe(3);
        expect(result.nextPageToken).toBe('next-page');
    });

    it('retries 429 and 5xx responses with bounded exponential backoff', async () => {
        const sleep = vi.fn(async () => {});
        mocks.gmailConfig.searchEmails
            .mockRejectedValueOnce(Object.assign(new Error('Rate limit exceeded'), { code: 429 }))
            .mockRejectedValueOnce(Object.assign(new Error('Backend error'), { response: { status: 503 } }))
            .mockResolvedValueOnce({
                messages: [{ id: 'm1' }],
                nextPageToken: null,
                resultSizeEstimate: 1,
            });

        const result = await fetchTransactionalEmails(userId, {
            daysBack: 90,
            retry: { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 15, sleep },
        });

        expect(mocks.gmailConfig.searchEmails).toHaveBeenCalledTimes(3);
        expect(sleep.mock.calls.map(([delay]) => delay)).toEqual([10, 15]);
        expect(result.emails[0].messageId).toBe('m1');
    });

    it('bounds retry attempts and surfaces the last transient error', async () => {
        const sleep = vi.fn(async () => {});
        const unavailable = Object.assign(new Error('Service unavailable'), {
            response: { status: 503 },
        });
        mocks.gmailConfig.searchEmails.mockRejectedValue(unavailable);

        await expect(fetchTransactionalEmails(userId, {
            retry: { maxRetries: 2, baseDelayMs: 5, maxDelayMs: 8, sleep },
        })).rejects.toMatchObject({ response: { status: 503 } });

        expect(mocks.gmailConfig.searchEmails).toHaveBeenCalledTimes(3);
        expect(sleep.mock.calls.map(([delay]) => delay)).toEqual([5, 8]);
    });

    it('marks the connection revoked and returns actionable reconnect error on 401', async () => {
        mocks.gmailConfig.searchEmails.mockRejectedValue(
            Object.assign(new Error('Invalid Credentials'), { code: 401 })
        );
        mocks.gmailConfig.refreshAccessToken.mockRejectedValue(
            Object.assign(new Error('invalid_grant: Token has been expired or revoked.'), {
                code: 400,
            })
        );

        await expect(fetchTransactionalEmails(userId, { daysBack: 30 })).rejects.toMatchObject({
            code: 'GMAIL_REAUTH_REQUIRED',
            status: 401,
            needsReconnect: true,
            action: 'reconnect',
        });

        expect(mocks.GmailToken.updateOne).toHaveBeenCalledTimes(1);
        expect(mocks.GmailToken.updateOne).toHaveBeenCalledWith(
            { userId },
            { $set: expect.objectContaining({ status: 'REVOKED', lastError: expect.any(String) }) }
        );
        expect(mocks.gmailConfig.searchEmails).toHaveBeenCalledTimes(1);
    });

    it('does not call Gmail when the stored connection is already revoked', async () => {
        mocks.GmailToken.findOne.mockResolvedValue(makeToken({ status: 'REVOKED' }));

        await expect(fetchTransactionalEmails(userId)).rejects.toMatchObject({
            code: 'GMAIL_REAUTH_REQUIRED',
            status: 401,
            needsReconnect: true,
        });
        expect(mocks.gmailConfig.searchEmails).not.toHaveBeenCalled();
        expect(mocks.gmailConfig.refreshAccessToken).not.toHaveBeenCalled();
    });
});
