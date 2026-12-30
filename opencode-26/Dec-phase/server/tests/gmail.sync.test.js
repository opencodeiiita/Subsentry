import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import { setTimeout as sleep } from 'node:timers/promises';
import request from 'supertest';
import app from '../src/app.js';
import { GmailToken } from '../src/models/GmailToken.js';
import { SubscriptionCandidate } from '../src/models/SubscriptionCandidate.js';
import { encryptToken, getEmailMetadata, refreshAccessToken, searchEmails } from '../src/config/gmail.config.js';
import { startDb, stopDb } from './helpers/testDb.js';

vi.mock('node:timers/promises', async (importOriginal) => {
  const setTimeout = vi.fn(async () => {});
  return { ...(await importOriginal()), setTimeout, default: { setTimeout } };
});
vi.mock('../src/config/gmail.config.js', async (importOriginal) => ({
  ...(await importOriginal()),
  exchangeCodeForTokens: async () => ({ access_token: 'access-new', refresh_token: 'refresh-new' }),
  getUserEmail: async () => 'reader@example.test',
  refreshAccessToken: vi.fn(),
  searchEmails: vi.fn(),
  getEmailMetadata: vi.fn(),
}));

const USER = 'user_reader';
const OTHER = 'user_other';
let token;

const httpError = (status, extra = {}) =>
  Object.assign(new Error(`HTTP ${status}`), { status, response: { status, headers: {}, data: {} }, ...extra });
const revoked = () => httpError(400, { response: { status: 400, headers: {}, data: { error: 'invalid_grant' } } });

const email = (id, sender = 'Netflix <info@netflix.com>') => ({
  messageId: id,
  subject: 'Your Netflix monthly subscription receipt',
  sender,
  snippet: 'Payment received. $15.49 billed monthly.',
  timestamp: '2026-12-01T10:00:00Z',
});
const page = (ids, nextPageToken = null) => ({ messages: ids.map((id) => ({ id })), nextPageToken });
const sync = (body = {}) =>
  request(app).post('/api/gmail/sync').set('Authorization', `Bearer ${token}`).send(body);
const status = () => request(app).get('/api/gmail/status').set('Authorization', `Bearer ${token}`);
const connect = (fields = {}) => GmailToken.create({
  userId: USER,
  email: 'reader@example.test',
  accessToken: encryptToken('access-old'),
  refreshToken: encryptToken('refresh-old'),
  expiresAt: new Date(Date.now() + 3_600_000),
  ...fields,
});

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(publicKey));
  vi.stubEnv('CLERK_SECRET_KEY', undefined);
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'ab'.repeat(32));
  vi.stubEnv('TOKEN_ENCRYPTION_KEY_PREVIOUS', undefined);
  await startDb();
  await SubscriptionCandidate.init();
  const now = Math.floor(Date.now() / 1000);
  token = await new SignJWT({ azp: 'http://localhost:3000' })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
    .setIssuer('https://clerk.example.com')
    .setSubject(USER)
    .setIssuedAt(now - 60)
    .setExpirationTime(now + 600)
    .sign(privateKey);
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await stopDb();
});

beforeEach(async () => {
  vi.resetAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  getEmailMetadata.mockImplementation(async (_token, id) => email(id));
  await Promise.all([GmailToken.deleteMany(), SubscriptionCandidate.deleteMany()]);
});

describe('Gmail sync paging and duplicates', () => {
  it('searches the chosen range and returns the counts for that page', async () => {
    await connect();
    searchEmails.mockResolvedValueOnce(page(['m1', 'm2'], 'page-2'));

    const { body } = await sync({ daysBack: 180, maxResults: 25, pageToken: 'page-1' }).expect(200);

    const [accessToken, query, maxResults, pageToken] = searchEmails.mock.calls[0];
    expect([accessToken, maxResults, pageToken]).toEqual(['access-old', 25, 'page-1']);
    expect(query).toMatch(/^\(.+\) newer_than:180d$/);
    expect(body).toEqual({
      success: true, daysBack: 180, nextPageToken: 'page-2',
      scannedCount: 2, newCandidatesCount: 2, skippedDuplicatesCount: 0, failedCount: 0,
    });
  });

  it('accepts the same options as a GET query', async () => {
    await connect();
    searchEmails.mockResolvedValueOnce(page(['m1']));
    const { body } = await request(app).get('/api/gmail/sync').query({ daysBack: 30, maxResults: 10 })
      .set('Authorization', `Bearer ${token}`).expect(200);
    expect(searchEmails.mock.calls[0][1]).toContain('newer_than:30d');
    expect(body).toMatchObject({ scannedCount: 1, newCandidatesCount: 1, nextPageToken: null });
  });

  it('skips processed emails in an overlapping scan and keeps earlier decisions', async () => {
    await connect();
    searchEmails.mockResolvedValueOnce(page(['m1', 'm2']));
    await sync({ daysBack: 30 }).expect(200);
    await SubscriptionCandidate.updateOne({ messageId: 'm1' }, { status: 'REJECTED' });
    getEmailMetadata.mockClear();

    searchEmails.mockResolvedValueOnce(page(['m1', 'm2', 'm3']));
    const { body } = await sync({ daysBack: 90 }).expect(200);

    expect(body).toMatchObject({ scannedCount: 3, newCandidatesCount: 1, skippedDuplicatesCount: 2 });
    expect(getEmailMetadata.mock.calls.map(([, id]) => id)).toEqual(['m3']);
    expect(await SubscriptionCandidate.countDocuments()).toBe(3);
    expect((await SubscriptionCandidate.findOne({ messageId: 'm1' })).status).toBe('REJECTED');
  });

  it('does not create duplicates when the same page is scanned twice at once', async () => {
    await connect();
    searchEmails.mockResolvedValue(page(['m1', 'm2', 'm3']));
    const results = await Promise.all([sync().expect(200), sync().expect(200)]);
    const total = (key) => results.reduce((sum, { body }) => sum + body[key], 0);
    expect([total('newCandidatesCount'), total('skippedDuplicatesCount'), total('failedCount')]).toEqual([3, 3, 0]);
    expect(await SubscriptionCandidate.countDocuments()).toBe(3);
  });

  it("does not treat another user's emails as processed", async () => {
    await connect();
    await SubscriptionCandidate.create({ userId: OTHER, messageId: 'm1', vendorName: 'Netflix', confidenceScore: 90, dedupeHash: 'x' });
    searchEmails.mockResolvedValueOnce(page(['m1']));
    const { body } = await sync().expect(200);
    expect(body).toMatchObject({ newCandidatesCount: 1, skippedDuplicatesCount: 0 });
  });

  it('keeps the next page when Gmail returns an empty one', async () => {
    await connect();
    searchEmails.mockResolvedValueOnce(page([], 'page-2'));
    const { body } = await sync().expect(200);
    expect(body).toMatchObject({ scannedCount: 0, nextPageToken: 'page-2' });
  });

  it('counts an email that cannot be read and still saves the rest', async () => {
    await connect();
    searchEmails.mockResolvedValueOnce(page(['gone', 'm1']));
    getEmailMetadata.mockImplementation(async (_token, id) => {
      if (id === 'gone') throw httpError(404);
      return email(id);
    });
    const { body } = await sync().expect(200);
    expect(body).toMatchObject({ scannedCount: 2, newCandidatesCount: 1, failedCount: 1 });
  });

  it.each([
    [{ daysBack: 45 }], [{ daysBack: 'all' }], [{ maxResults: 0 }], [{ maxResults: 101 }],
    [{ maxResults: 2.5 }], [{ pageToken: { $ne: null } }],
  ])('rejects %j without calling Gmail', async (body) => {
    await connect();
    await sync(body).expect(400);
    expect(searchEmails).not.toHaveBeenCalled();
  });

  it('asks for a new scan when Gmail no longer accepts the page token', async () => {
    await connect();
    searchEmails.mockRejectedValue(httpError(400));
    const { body } = await sync({ pageToken: 'stale' }).expect(400);
    expect(body.restartRequired).toBe(true);
  });
});

describe('Gmail sync retries', () => {
  it.each([
    ['429', httpError(429)],
    ['503', httpError(503)],
    ['a 403 quota error', httpError(403, { errors: [{ reason: 'userRateLimitExceeded' }] })],
    ['a dropped connection', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })],
  ])('retries %s with growing delays and then succeeds', async (_name, error) => {
    await connect();
    searchEmails.mockRejectedValueOnce(error).mockRejectedValueOnce(error).mockResolvedValueOnce(page(['m1']));
    const { body } = await sync().expect(200);
    expect(body.newCandidatesCount).toBe(1);
    const [first, second] = sleep.mock.calls.map(([ms]) => ms);
    expect(first).toBeGreaterThanOrEqual(500);
    expect(second).toBeGreaterThan(first);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('waits as long as Retry-After asks, up to 8 seconds', async () => {
    await connect();
    const wait = (seconds) => httpError(429, { response: { status: 429, headers: { 'retry-after': seconds } } });
    searchEmails.mockRejectedValueOnce(wait('3')).mockRejectedValueOnce(wait('600')).mockResolvedValueOnce(page([]));
    await sync().expect(200);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([3000, 8000]);
  });

  it.each([[429, 429], [500, 503]])('gives up on %i after four tries and stays connected', async (code, expected) => {
    await connect();
    searchEmails.mockRejectedValue(httpError(code));
    const { body } = await sync().expect(expected);
    expect(body.needsReconnect).toBeUndefined();
    expect(searchEmails).toHaveBeenCalledTimes(4);
    expect((await status().expect(200)).body.connected).toBe(true);
  });

  it('fails the page instead of losing emails when reading them is rate limited', async () => {
    await connect();
    searchEmails.mockResolvedValue(page(['m1', 'm2'], 'page-2'));
    getEmailMetadata.mockImplementation(async (_token, id) => {
      if (id === 'm2') throw httpError(429);
      return email(id);
    });
    await sync().expect(429);

    getEmailMetadata.mockImplementation(async (_token, id) => email(id));
    const { body } = await sync().expect(200);
    expect(body).toMatchObject({ newCandidatesCount: 2, nextPageToken: 'page-2' });
  });

  it('does not retry other errors', async () => {
    await connect();
    searchEmails.mockRejectedValue(httpError(403));
    await sync().expect(500);
    expect(searchEmails).toHaveBeenCalledTimes(1);
  });
});

describe('Revoked Gmail access', () => {
  it('refreshes a rejected access token once and carries on', async () => {
    await connect();
    searchEmails.mockRejectedValueOnce(httpError(401)).mockResolvedValueOnce(page(['m1']));
    refreshAccessToken.mockResolvedValueOnce({ access_token: 'access-new' });
    await sync().expect(200);
    expect(searchEmails.mock.calls.map(([accessToken]) => accessToken)).toEqual(['access-old', 'access-new']);
  });

  it.each([
    ['the refresh token is revoked', () => refreshAccessToken.mockRejectedValue(revoked())],
    ['Gmail rejects the renewed token', () => refreshAccessToken.mockResolvedValue({ access_token: 'access-new' })],
  ])('asks the user to reconnect when %s', async (_name, arrange) => {
    await connect();
    searchEmails.mockRejectedValue(httpError(401));
    arrange();

    const { body } = await sync().expect(401);
    expect(body).toMatchObject({ needsReconnect: true, error: expect.stringContaining('reconnect Gmail') });
    expect((await status().expect(200)).body).toEqual({
      success: true, connected: false, needsReconnect: true, email: 'reader@example.test',
    });

    searchEmails.mockClear();
    await sync().expect(401);
    expect(searchEmails).not.toHaveBeenCalled();
  });

  it('works again after reconnecting', async () => {
    await connect({ needsReconnect: true });
    const { body } = await request(app).get('/api/gmail/auth').set('Authorization', `Bearer ${token}`).expect(200);
    const state = new URL(body.authUrl).searchParams.get('state');
    await request(app).get('/api/gmail/callback').query({ code: 'code', state })
      .expect(302).expect('Location', /gmail=success/);
    searchEmails.mockResolvedValueOnce(page(['m1']));
    await sync().expect(200);
    expect((await status().expect(200)).body.connected).toBe(true);
  });

  it('does not flag a connection that was renewed during the scan', async () => {
    await connect();
    searchEmails.mockRejectedValue(httpError(401));
    refreshAccessToken.mockImplementation(async () => {
      await GmailToken.updateOne({ userId: USER }, { refreshToken: encryptToken('refresh-new') });
      throw revoked();
    });
    await sync().expect(401);
    expect((await GmailToken.findOne({ userId: USER })).needsReconnect).toBe(false);
  });

  it('keeps the connection when Google is only briefly unavailable', async () => {
    await connect({ expiresAt: new Date(0) });
    refreshAccessToken.mockRejectedValue(httpError(503));
    expect((await status().expect(200)).body.connected).toBe(true);

    refreshAccessToken.mockRejectedValue(revoked());
    expect((await status().expect(200)).body).toMatchObject({ connected: false, needsReconnect: true });
  });
});
