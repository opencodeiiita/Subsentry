import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { GmailToken } from '../src/models/GmailToken.js';
import { SubscriptionCandidate } from '../src/models/SubscriptionCandidate.js';
import {
  buildSearchQuery,
  isRevokedTokenError,
  isTransientGmailError,
  normalizeDaysBack,
  withRetry,
} from '../src/services/emailFetcher.js';
import * as gmailConfig from '../src/config/gmail.config.js';

const verifyTokenMock = vi.hoisted(() => vi.fn());

vi.mock('@clerk/backend', () => ({
  verifyToken: verifyTokenMock,
}));

const app = createApp();

describe('Gmail Sync Controls, Pagination & Safe Retries (#529)', () => {
  let candidates;
  let deletedTokenUsers;

  beforeEach(() => {
    process.env.CLERK_SECRET_KEY = 'sk_test_mock_key';
    process.env.TOKEN_ENCRYPTION_KEY = 'a'.repeat(64);
    candidates = [];
    deletedTokenUsers = [];

    verifyTokenMock.mockImplementation(async (token) => {
      if (token === 'token-user-a') return { sub: 'user_a' };
      throw new Error('Invalid token');
    });

    const encryptedAccess = gmailConfig.encryptToken('valid-access-token');
    const encryptedRefresh = gmailConfig.encryptToken('valid-refresh-token');

    vi.spyOn(GmailToken, 'findOne').mockImplementation(async ({ userId }) => {
      if (userId !== 'user_a') return null;
      return {
        userId: 'user_a',
        email: 'user@example.com',
        accessToken: encryptedAccess,
        refreshToken: encryptedRefresh,
        expiresAt: new Date(Date.now() + 3600 * 1000),
        isModified: () => false,
        save: async function save() {
          return this;
        },
      };
    });

    vi.spyOn(GmailToken, 'deleteOne').mockImplementation(async ({ userId }) => {
      deletedTokenUsers.push(userId);
      return { deletedCount: 1 };
    });

    vi.spyOn(SubscriptionCandidate, 'findOne').mockImplementation(async ({ userId, messageId }) => {
      return candidates.find((c) => c.userId === userId && c.messageId === messageId) || null;
    });

    vi.spyOn(SubscriptionCandidate, 'updateOne').mockImplementation(async (filter, update) => {
      const exists = candidates.find(
        (c) => c.userId === filter.userId && c.messageId === filter.messageId
      );
      if (exists) {
        return { upsertedCount: 0 };
      }
      candidates.push({ ...(update.$setOnInsert || {}) });
      return { upsertedCount: 1 };
    });
  });

  it('builds deterministic UTC date-windowed search queries and validates daysBack', () => {
    const fixedNow = new Date('2026-12-24T12:00:00Z');
    const query = buildSearchQuery(['invoice', 'receipt'], 30, fixedNow);
    expect(query).toBe('((invoice) OR (receipt)) after:2026/11/24');

    expect(normalizeDaysBack(undefined)).toBeNull();
    expect(normalizeDaysBack(90)).toBe(90);
    expect(() => normalizeDaysBack(0)).toThrow(/daysBack/);
    expect(() => normalizeDaysBack(-5)).toThrow(/daysBack/);
    expect(() => normalizeDaysBack('abc')).toThrow(/daysBack/);
  });

  it('retries transient 429 and 5xx errors with bounded exponential backoff', async () => {
    const sleepCalls = [];
    let attempt = 0;

    const result = await withRetry(
      async () => {
        attempt++;
        if (attempt === 1) {
          const err = new Error('Rate Limit Exceeded');
          err.code = 429;
          throw err;
        }
        if (attempt === 2) {
          const err = new Error('Backend Error');
          err.code = 503;
          throw err;
        }
        return 'ok';
      },
      {
        maxRetries: 3,
        baseDelayMs: 100,
        maxDelayMs: 1000,
        sleepFn: async (ms) => sleepCalls.push(ms),
        jitterFn: () => 0,
      }
    );

    expect(result).toBe('ok');
    expect(attempt).toBe(3);
    expect(sleepCalls).toEqual([100, 200]);

    expect(isTransientGmailError({ code: 429, message: 'Too many requests' })).toBe(true);
    expect(isTransientGmailError({ code: 500, message: 'Internal error' })).toBe(true);
    expect(isTransientGmailError({ code: 400, message: 'Bad query' })).toBe(false);
    expect(isRevokedTokenError({ message: 'invalid_grant' })).toBe(true);
  });

  it('supports GET and POST /api/gmail/sync with pagination metadata and duplicate skipping', async () => {
    const page1Ids = [{ id: 'msg-1' }, { id: 'msg-2' }];
    const page2Ids = [{ id: 'msg-2' }, { id: 'msg-3' }]; // msg-2 overlaps!

    const searchSpy = vi
      .spyOn(gmailConfig, 'searchEmails')
      .mockResolvedValueOnce({
        messages: page1Ids,
        nextPageToken: 'cursor-page-2',
        resultSizeEstimate: 3,
      })
      .mockResolvedValueOnce({
        messages: page2Ids,
        nextPageToken: null,
        resultSizeEstimate: 3,
      });

    vi.spyOn(gmailConfig, 'getEmailMetadata').mockImplementation(async (_token, id) => ({
      messageId: id,
      subject: `Your Netflix monthly receipt #${id}`,
      sender: 'billing@netflix.com',
      timestamp: '2026-12-20T00:00:00Z',
      snippet: 'Thank you for your payment of $15.99 for your Netflix subscription.',
    }));

    const firstRes = await request(app)
      .post('/api/gmail/sync')
      .set('Authorization', 'Bearer token-user-a')
      .send({ daysBack: 90, maxResults: 2 });

    expect(firstRes.status).toBe(200);
    expect(firstRes.body.daysBack).toBe(90);
    expect(firstRes.body.nextPageToken).toBe('cursor-page-2');
    expect(firstRes.body.hasMore).toBe(true);
    expect(firstRes.body.scannedCount).toBe(2);
    expect(firstRes.body.newCandidatesCount).toBe(2);
    expect(firstRes.body.skippedDuplicatesCount).toBe(0);
    expect(searchSpy.mock.calls[0][1]).toContain('after:');

    // Overlapping second page skips msg-2 without failing
    const secondRes = await request(app)
      .get('/api/gmail/sync?daysBack=90&maxResults=2&pageToken=cursor-page-2')
      .set('Authorization', 'Bearer token-user-a');

    expect(secondRes.status).toBe(200);
    expect(secondRes.body.hasMore).toBe(false);
    expect(secondRes.body.nextPageToken).toBeNull();
    expect(secondRes.body.scannedCount).toBe(2);
    expect(secondRes.body.newCandidatesCount).toBe(1);
    expect(secondRes.body.skippedDuplicatesCount).toBe(1);
    expect(candidates).toHaveLength(3);
  });

  it('returns 401 reconnect state and deletes stale token when Google revokes access', async () => {
    vi.spyOn(gmailConfig, 'searchEmails').mockRejectedValue(
      new Error('invalid_grant: Token has been expired or revoked')
    );

    const res = await request(app)
      .post('/api/gmail/sync')
      .set('Authorization', 'Bearer token-user-a')
      .send({ daysBack: 30 });

    expect(res.status).toBe(401);
    expect(res.body.code).toBe('GMAIL_TOKEN_REVOKED');
    expect(res.body.needsReconnect).toBe(true);
    expect(deletedTokenUsers).toContain('user_a');
  });

  it('rejects invalid daysBack query values with 400', async () => {
    const res = await request(app)
      .get('/api/gmail/sync?daysBack=-10')
      .set('Authorization', 'Bearer token-user-a');

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });
});
