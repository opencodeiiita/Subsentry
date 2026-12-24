import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import app from '../src/app.js';
import { decryptToken, encryptToken, googleRequests } from '../src/config/gmail.config.js';
import { GmailToken } from '../src/models/GmailToken.js';
import { IgnoredEmail } from '../src/models/IgnoredEmail.js';
import { SubscriptionCandidate } from '../src/models/SubscriptionCandidate.js';
import { timer } from '../src/services/gmailErrors.js';
import { googleError, startFakeGoogle, tokenError } from './helpers/fakeGoogle.js';
import { startDb, stopDb } from './helpers/testDb.js';

const ME = 'user_me';
const OTHER = 'user_other';
const HOUR = 3_600_000;
const logins = {};
let google;
let waits;

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(publicKey));
  vi.stubEnv('CLERK_SECRET_KEY', undefined);
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'ab'.repeat(32));
  vi.stubEnv('TOKEN_ENCRYPTION_KEY_PREVIOUS', undefined);
  vi.stubEnv('GOOGLE_CLIENT_ID', 'client-id');
  vi.stubEnv('GOOGLE_CLIENT_SECRET', 'client-secret');
  for (const user of [ME, OTHER]) {
    logins[user] = await new SignJWT({ azp: 'http://localhost:3000' })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
      .setIssuer('https://clerk.example.com')
      .setSubject(user)
      .setIssuedAt(Math.floor(Date.now() / 1000) - 60)
      .setExpirationTime('1h')
      .sign(privateKey);
  }
  await startDb();
  await Promise.all([GmailToken, IgnoredEmail, SubscriptionCandidate].map((model) => model.init()));
  google = await startFakeGoogle();
}, 120_000);

afterAll(async () => {
  await google?.stop();
  vi.unstubAllEnvs();
  await stopDb();
});

beforeEach(async () => {
  google.reset();
  waits = [];
  vi.spyOn(timer, 'sleep').mockImplementation(async (ms) => { waits.push(ms); });
  await Promise.all([GmailToken, IgnoredEmail, SubscriptionCandidate].map((model) => model.deleteMany({})));
  await connect(ME);
});

const connect = (userId, fields = {}) => GmailToken.create({
  userId,
  email: `${userId}@example.test`,
  accessToken: encryptToken('access-1'),
  refreshToken: encryptToken('refresh-1'),
  expiresAt: new Date(Date.now() + HOUR),
  ...fields,
});

const call = (method, path, user = ME) =>
  request(app)[method](`/api/gmail/${path}`).set('Authorization', `Bearer ${logins[user]}`);
const sync = (body = {}, user = ME) => call('post', 'sync', user).send(body);
const status = async () => (await call('get', 'status').expect(200)).body;
const candidates = () => SubscriptionCandidate.find({ userId: ME }).distinct('messageId');

const subscription = (id, daysAgo = 1) => ({
  id, daysAgo, sender: 'Netflix <info@netflix.com>', subject: 'Your receipt', snippet: 'We charged $15.49 per month',
});
// Matches the search, but the parser scores it too low to be a subscription.
const ordinary = (id, daysAgo = 1) => ({
  id, daysAgo, sender: 'Corner Shop <orders@cornershop.com>', subject: 'Order receipt', snippet: 'Thanks for your order',
});
const many = (count, make = subscription, daysAgo = 1, prefix = 'm') =>
  Array.from({ length: count }, (_, index) => make(`${prefix}${index}`, daysAgo));

/** Follow the cursor from the first page to the last. */
async function scanAll(options) {
  const pages = [];
  let pageToken = null;
  do {
    const { body } = await sync({ ...options, pageToken }).expect(200);
    pages.push(body);
    pageToken = body.nextPageToken;
  } while (pageToken);
  return pages;
}

const sum = (pages, key) => pages.reduce((total, page) => total + page[key], 0);
const expectCountsToAddUp = (page) => expect(
  page.newCandidatesCount + page.skippedDuplicatesCount + page.ignoredCount + page.errorCount,
).toBe(page.scannedCount);

describe('scanning a date range page by page', () => {
  it.each(['get', 'post'])('accepts the options through %s and returns the paging fields', async (method) => {
    google.messages = [subscription('new', 5), ordinary('shop', 6), subscription('later', 7), subscription('old', 120)];
    const options = { daysBack: 90, maxResults: 2 };
    const req = call(method, 'sync');
    const { body } = await (method === 'get' ? req.query(options) : req.send(options)).expect(200);

    expect(body).toEqual({
      success: true, daysBack: 90, nextPageToken: 'after-2', totalCount: 3,
      scannedCount: 2, newCandidatesCount: 1, skippedDuplicatesCount: 0, ignoredCount: 1, errorCount: 0,
    });
    // The outer brackets matter: without them the range would only apply to the last keyword.
    expect(google.requests[0].params).toMatchObject({
      maxResults: '2',
      q: '((invoice) OR (subscription) OR (renewal) OR (payment) OR (receipt) OR (billing)) newer_than:90d',
    });
  });

  it('stages subscriptions without a guessed renewal date and ignores mail without a sender name', async () => {
    google.messages = [subscription('a'), { ...ordinary('b'), sender: '<someone@gmail.com>' }];
    const { body } = await sync().expect(200);
    expect(body).toMatchObject({ newCandidatesCount: 1, ignoredCount: 1, errorCount: 0 });
    const candidate = await SubscriptionCandidate.findOne().lean();
    expect(candidate).toMatchObject({ messageId: 'a', status: 'PENDING', extractedData: { amount: 15.49, renewalDate: null } });
  });

  it('reaches every email exactly once, using the same query on every page', async () => {
    google.messages = [...many(4), ...many(3, ordinary, 2, 'shop')];
    const pages = await scanAll({ daysBack: 30, maxResults: 3 });

    expect(pages.map((page) => page.scannedCount)).toEqual([3, 3, 1]);
    pages.forEach(expectCountsToAddUp);
    expect(sum(pages, 'newCandidatesCount')).toBe(4);
    expect(sum(pages, 'ignoredCount')).toBe(3);
    expect(google.ids().sort()).toEqual(google.messages.map((message) => message.id).sort());
    expect(new Set(google.requests.filter((r) => r.type === 'list').map((r) => r.params.q)).size).toBe(1);
  });

  it('returns an exact total on the first page only, and scans without one if counting fails', async () => {
    google.messages = many(6);
    const [first, second] = await scanAll({ maxResults: 3 });
    expect([first.totalCount, second.totalCount]).toEqual([6, null]);

    google.intercept = ({ params }) => (params.maxResults === '500' ? googleError(500, 'backendError') : undefined);
    const { body } = await sync({ maxResults: 3 }).expect(200);
    expect(body).toMatchObject({ totalCount: null, scannedCount: 3 });
  });

  it('stops counting when the time for the page is up', async () => {
    google.messages = many(1200, ordinary);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      google.intercept = ({ params }) => {
        if (params.maxResults === '500') vi.setSystemTime(Date.now() + 30_000);
      };
      const { body } = await sync({ maxResults: 1 }).expect(200);
      expect(body).toMatchObject({ totalCount: null, scannedCount: 1 });
      expect(google.requests.filter((r) => r.params.maxResults === '500')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('defaults to 50 emails from 30 days and cuts larger pages to 100', async () => {
    await sync().expect(200);
    await sync({ maxResults: 500 }).expect(200);
    const [first, second] = google.requests.map((r) => r.params);
    expect(first).toMatchObject({ maxResults: '50', q: expect.stringContaining('newer_than:30d') });
    expect(second.maxResults).toBe('100');
  });

  it('keeps the cursor when Gmail returns a page without emails', async () => {
    google.intercept = ({ type }) => (type === 'list' ? { status: 200, body: { nextPageToken: 'after-9' } } : undefined);
    const { body } = await sync().expect(200);
    expect(body).toMatchObject({ scannedCount: 0, nextPageToken: 'after-9' });
  });

  it.each([
    { daysBack: 0 }, { daysBack: 366 }, { daysBack: -5 }, { daysBack: '30d' }, { daysBack: 1.5 }, { daysBack: true },
    { maxResults: 0 }, { maxResults: 'all' }, { pageToken: { $ne: null } }, { pageToken: 7 },
  ])('rejects %j before calling Google', async (options) => {
    const { body } = await sync(options).expect(400);
    expect(body).toMatchObject({ success: false, code: 'INVALID_SYNC_OPTIONS', error: expect.any(String) });
    expect(google.requests).toEqual([]);
  });

  it('explains a cursor Gmail no longer accepts, without retrying it', async () => {
    const { body } = await sync({ pageToken: 'expired' }).expect(400);
    expect(body.code).toBe('INVALID_PAGE_TOKEN');
    expect(google.count('list')).toBe(1);
  });
});

it('still lists /emails in the order Gmail returned them', async () => {
  google.messages = many(6);
  google.intercept = ({ id }) => new Promise((resolve) => setTimeout(resolve, id === 'm0' ? 60 : 0));
  const { body } = await call('get', 'emails').expect(200);
  expect(body.emails.map((email) => email.messageId)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm5']);
});

describe('scanning an overlapping range', () => {
  it('downloads only what earlier scans have not handled, ignored emails included', async () => {
    google.messages = [subscription('a', 1), ordinary('b', 2), subscription('c', 60), ordinary('d', 70)];
    await sync({ daysBack: 30 }).expect(200);
    google.requests = [];

    const { body } = await sync({ daysBack: 90 }).expect(200);
    expect(google.ids().sort()).toEqual(['c', 'd']);
    expect(body).toMatchObject({ scannedCount: 4, newCandidatesCount: 1, skippedDuplicatesCount: 2, ignoredCount: 1 });

    google.requests = [];
    const again = await sync({ daysBack: 90 }).expect(200);
    expect(again.body).toMatchObject({ scannedCount: 4, skippedDuplicatesCount: 4, newCandidatesCount: 0 });
    expect(google.requests.map((r) => r.type)).toEqual(['list']);
  });

  it('never reopens a decision', async () => {
    google.messages = many(2);
    await sync().expect(200);
    await SubscriptionCandidate.updateOne({ messageId: 'm0' }, { status: 'REJECTED' });
    await SubscriptionCandidate.updateOne({ messageId: 'm1' }, { status: 'APPROVED' });

    await sync({ daysBack: 90 }).expect(200);
    const rows = await SubscriptionCandidate.find().sort({ messageId: 1 }).lean();
    expect(rows.map((row) => row.status)).toEqual(['REJECTED', 'APPROVED']);
  });

  it('creates no duplicates when two scans run at the same time', async () => {
    google.messages = [...many(12), ...many(6, ordinary, 1, 'shop')];
    const results = await Promise.all([sync(), sync()]);

    for (const { status: code, body } of results) {
      expect(code).toBe(200);
      expectCountsToAddUp(body);
    }
    expect(sum(results.map((r) => r.body), 'newCandidatesCount')).toBe(12);
    expect(await SubscriptionCandidate.countDocuments()).toBe(12);
    expect(await IgnoredEmail.countDocuments()).toBe(6);
  });

  it('keeps accounts separate and forgets ignored emails on disconnect', async () => {
    await connect(OTHER);
    google.messages = [subscription('a'), ordinary('b')];
    await sync().expect(200);
    const { body } = await sync({}, OTHER).expect(200);
    expect(body).toMatchObject({ newCandidatesCount: 1, ignoredCount: 1, skippedDuplicatesCount: 0 });

    await call('post', 'disconnect').expect(200);
    expect(await IgnoredEmail.distinct('userId')).toEqual([OTHER]);
  });
});

describe('temporary Gmail failures', () => {
  it.each([
    ['429', () => googleError(429, 'rateLimitExceeded')],
    ['403 rate limit', () => googleError(403, 'userRateLimitExceeded')],
    ['500', () => googleError(500, 'backendError')],
    ['503', () => googleError(503, 'backendError')],
    ['dropped connection', () => 'drop'],
  ])('retries after a %s with growing waits', async (_name, failure) => {
    google.messages = many(2);
    google.intercept = ({ type }, nth) => (type === 'list' && nth <= 3 ? failure() : undefined);
    const { body } = await sync().expect(200);

    expect(body.newCandidatesCount).toBe(2);
    expect(google.count('list')).toBe(4);
    expect(waits).toHaveLength(3);
    [1000, 2000, 4000].forEach((base, index) => {
      expect(waits[index]).toBeGreaterThanOrEqual(base);
      expect(waits[index]).toBeLessThan(base + 1000);
    });
  });

  it('gives up on a request that never answers', async () => {
    googleRequests.timeoutMs = 100;
    try {
      google.intercept = () => 'hang';
      const { body } = await sync().expect(503);
      expect(body.code).toBe('GMAIL_UNAVAILABLE');
      expect(google.count('list')).toBe(4);
    } finally {
      googleRequests.timeoutMs = 8000;
    }
  });

  it('stops after three retries and says when to try again', async () => {
    google.intercept = () => googleError(429, 'rateLimitExceeded');
    const res = await sync().expect(429).expect('Retry-After', '60');
    expect(res.body).toMatchObject({ code: 'GMAIL_RATE_LIMITED', retryAfter: 60 });
    expect(res.body).not.toHaveProperty('reconnectRequired');
    expect(google.count('list')).toBe(4);
  });

  it('waits as long as Google asks, or hands a longer wait to the user', async () => {
    google.intercept = (_request, nth) =>
      (nth === 1 ? googleError(429, 'rateLimitExceeded', 'Slow down', { 'retry-after': '6' }) : undefined);
    await sync().expect(200);
    expect(waits).toEqual([6000]);

    google.reset();
    waits = [];
    google.intercept = () => googleError(429, 'rateLimitExceeded', 'Slow down', { 'retry-after': '120' });
    const { body } = await sync().expect(429);
    expect(body.retryAfter).toBe(120);
    expect([waits, google.count('list')]).toEqual([[], 1]);
  });

  it('shares one wait per page and then requests only the missing emails', async () => {
    google.messages = many(30);
    let limited = true;
    google.intercept = ({ type }, nth) =>
      (type === 'get' && nth > 12 && limited ? googleError(429, 'rateLimitExceeded') : undefined);
    timer.sleep.mockImplementation(async (ms) => { waits.push(ms); limited = false; });

    const { body } = await sync().expect(200);
    expect(body).toMatchObject({ scannedCount: 30, newCandidatesCount: 30, errorCount: 0 });
    expect(waits).toHaveLength(1);
    expect(google.count('get')).toBeLessThanOrEqual(30 + 10);
    expect(google.peakDownloads).toBeLessThanOrEqual(10);
  });

  it('loses nothing when a page cannot be finished', async () => {
    google.messages = many(8);
    const first = (await sync({ maxResults: 4 }).expect(200)).body;

    google.intercept = ({ type, id }) =>
      (type === 'get' && id === 'm6' ? googleError(429, 'rateLimitExceeded') : undefined);
    const resume = { maxResults: 4, pageToken: first.nextPageToken };
    await sync(resume).expect(429);
    expect(await candidates()).toHaveLength(4);

    google.intercept = () => {};
    const { body } = await sync(resume).expect(200);
    expect(body).toMatchObject({ scannedCount: 4, newCandidatesCount: 4, skippedDuplicatesCount: 0 });
    expect(await candidates()).toHaveLength(8);
  });

  it('stops the page during an outage', async () => {
    google.messages = many(20);
    google.intercept = ({ type }) => (type === 'get' ? googleError(503, 'backendError') : undefined);
    const { body } = await sync().expect(503);
    expect(body.code).toBe('GMAIL_UNAVAILABLE');
    expect(await candidates()).toEqual([]);
  });

  it('does not let one broken email block the rest, and tries it again on the next scan', async () => {
    google.messages = many(5);
    google.intercept = ({ id }) => (id === 'm2' ? googleError(500, 'backendError') : undefined);
    const { body } = await sync().expect(200);
    expect(body).toMatchObject({ scannedCount: 5, newCandidatesCount: 4, errorCount: 1 });

    google.intercept = () => {};
    const next = await sync().expect(200);
    expect(next.body).toMatchObject({ newCandidatesCount: 1, skippedDuplicatesCount: 4, errorCount: 0 });
  });

  it('counts an email deleted during the scan as ignored', async () => {
    google.messages = many(2);
    google.intercept = ({ id }) => (id === 'm1' ? googleError(404, 'notFound') : undefined);
    const { body } = await sync().expect(200);
    expect(body).toMatchObject({ scannedCount: 2, newCandidatesCount: 1, ignoredCount: 1, errorCount: 0 });
  });

  it('fails the page when the database does, so the same page can be repeated', async () => {
    google.messages = many(3);
    vi.spyOn(SubscriptionCandidate, 'updateOne').mockRejectedValueOnce(new Error('connection lost'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { body } = await sync().expect(500);
    expect(body).toEqual({ success: false, error: 'Failed to sync Gmail' });

    await sync().expect(200);
    expect(await candidates()).toHaveLength(3);
  });
});

it('neither retries nor disconnects when Google refuses for a reason it does not know', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  google.intercept = () => googleError(403, 'domainPolicy', 'Disabled by the administrator');
  const { body } = await sync().expect(500);
  expect(body).toEqual({ success: false, error: 'Failed to sync Gmail' });
  expect(google.count('list')).toBe(1);
  expect(await status()).toMatchObject({ connected: true });
});

describe('the Gmail connection', () => {
  const revoke = () => {
    google.accessToken = 'someone-elses';
    google.intercept = ({ type }) => (type === 'token' ? tokenError(400, 'invalid_grant') : undefined);
  };

  it('refreshes a rejected access token once and carries on', async () => {
    google.messages = many(2);
    google.accessToken = 'access-2';
    const { body } = await sync().expect(200);
    expect(body.newCandidatesCount).toBe(2);
    expect(google.count('token')).toBe(1);
    expect(decryptToken((await GmailToken.findOne({ userId: ME })).accessToken)).toBe('access-2');
  });

  it('asks to reconnect after access is revoked, and keeps asking until it happens', async () => {
    revoke();
    const { body } = await sync().expect(401);
    expect(body).toMatchObject({ code: 'GMAIL_RECONNECT_REQUIRED', reconnectRequired: true });

    const stored = await GmailToken.findOne({ userId: ME }).lean();
    expect(stored).not.toHaveProperty('accessToken');
    expect(stored).not.toHaveProperty('refreshToken');

    google.requests = [];
    for (let reload = 0; reload < 2; reload += 1) {
      expect(await status()).toMatchObject({ connected: false, reconnectRequired: true, email: stored.email });
    }
    for (const [method, path] of [['get', 'emails'], ['post', 'parse'], ['post', 'save']]) {
      expect((await call(method, path).expect(401)).body.reconnectRequired).toBe(true);
    }
    expect(google.requests).toEqual([]);

    google.reset();
    const auth = await call('get', 'auth').expect(200);
    const state = new URL(auth.body.authUrl).searchParams.get('state');
    await request(app).get('/api/gmail/callback').query({ code: 'code', state }).expect('Location', /gmail=success/);
    expect(await status()).toEqual({
      success: true, connected: true, email: 'me@example.test', connectedAt: expect.any(String),
    });
    const { expiresAt } = await GmailToken.findOne({ userId: ME });
    expect(Math.abs(expiresAt - Date.now() - HOUR)).toBeLessThan(60_000);
    await sync().expect(200);
  });

  it('asks to reconnect when stored tokens cannot be read, but keeps them in case the key was wrong', async () => {
    vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'cd'.repeat(32));
    try {
      expect((await sync().expect(401)).body.reconnectRequired).toBe(true);
      expect(await status()).toMatchObject({ connected: false, reconnectRequired: true });
    } finally {
      vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'ab'.repeat(32));
    }
    expect(await status()).toMatchObject({ connected: true });
  });

  it('asks to reconnect when Gmail permission was not granted', async () => {
    google.intercept = ({ type }) => (type === 'list' ? googleError(403, 'insufficientPermissions') : undefined);
    expect((await sync().expect(401)).body.reconnectRequired).toBe(true);
    expect(await status()).toMatchObject({ connected: false, reconnectRequired: true });
  });

  it.each([
    ['an outage', () => 'drop'],
    ['a wrong client secret', () => tokenError(401, 'invalid_client')],
  ])('keeps the connection when a refresh fails because of %s', async (_name, failure) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await GmailToken.updateOne({ userId: ME }, { expiresAt: new Date(0) });
    google.intercept = ({ type }) => (type === 'token' ? failure() : undefined);

    const { body } = await sync().expect(503);
    expect(body).not.toHaveProperty('reconnectRequired');
    expect(await status()).toMatchObject({ connected: true });

    google.intercept = () => {};
    await sync().expect(200);
  });

  it.each([
    ['rejected', () => tokenError(400, 'invalid_grant'), 503],
    ['accepted', () => undefined, 200],
  ])('leaves a new connection alone when a refresh of the old one is %s', async (_name, answer, code) => {
    await GmailToken.updateOne({ userId: ME }, { expiresAt: new Date(0) });
    google.intercept = async ({ type }) => {
      if (type !== 'token') return undefined;
      await GmailToken.updateOne({ userId: ME }, {
        accessToken: encryptToken('brand-new'), connectedAt: new Date(Date.now() + 1000),
        expiresAt: new Date(Date.now() + HOUR),
      });
      return answer();
    };
    await sync().expect(code);
    const stored = await GmailToken.findOne({ userId: ME });
    expect(decryptToken(stored.accessToken)).toBe('brand-new');
  });

  it('says so when Gmail was never connected', async () => {
    const { body } = await sync({}, OTHER).expect(400);
    expect(body.code).toBe('GMAIL_NOT_CONNECTED');
  });
});

describe('the scan limit', () => {
  it('covers sync and tells the browser how long to wait', async () => {
    vi.stubEnv('RATE_LIMIT_IN_TESTS', 'true');
    vi.stubEnv('RATE_LIMIT_GMAIL_SCAN_MAX', '1');
    try {
      await sync();
      const res = await sync().set('Origin', 'http://localhost:3000').expect(429);
      expect(res.body.error.code).toBe('RATE_LIMITED');
      expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
      expect(res.headers['access-control-expose-headers']).toContain('Retry-After');
    } finally {
      vi.stubEnv('RATE_LIMIT_IN_TESTS', undefined);
      vi.stubEnv('RATE_LIMIT_GMAIL_SCAN_MAX', undefined);
    }
  });
});
