import { randomBytes } from 'node:crypto';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import { Types } from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../src/app.js';
import { decryptToken, encryptToken, searchEmails } from '../src/config/gmail.config.js';
import { AlertRule } from '../src/models/AlertRule.js';
import { GmailToken } from '../src/models/GmailToken.js';
import { Subscription } from '../src/models/Subscription.js';
import { SubscriptionCandidate } from '../src/models/SubscriptionCandidate.js';
import { startDb, clearDb, stopDb } from './helpers/testDb.js';

// Keep Clerk verification, token encryption and MongoDB real. Only replace Google I/O.
vi.mock('../src/config/gmail.config.js', async (importOriginal) => ({
  ...(await importOriginal()),
  exchangeCodeForTokens: async () => ({ access_token: 'access', refresh_token: 'refresh' }),
  getUserEmail: async () => 'alice@example.test',
  searchEmails: vi.fn(async () => ({ messages: [] })),
}));

const api = request(app);
const alice = 'user_alice';
const bob = 'user_bob';
const missingId = new Types.ObjectId().toString();
let aliceToken, bobToken, expired, forged;

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const other = await generateKeyPair('RS256');
  vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(publicKey));
  vi.stubEnv('CLERK_SECRET_KEY', undefined);
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  vi.stubEnv('TOKEN_ENCRYPTION_KEY', randomBytes(32).toString('hex'));
  vi.stubEnv('GOOGLE_CLIENT_ID', 'test-client');
  vi.stubEnv('RATE_LIMIT_IN_TESTS', 'false');

  const now = Math.floor(Date.now() / 1000);
  const sign = (sub, key = privateKey, exp = now + 600) =>
    new SignJWT({ sub, azp: 'http://localhost:3000' })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
      .setIssuer('https://clerk.example.com')
      .setIssuedAt(now - 300)
      .setNotBefore(now - 300)
      .setExpirationTime(exp)
      .sign(key);

  aliceToken = await sign(alice);
  bobToken = await sign(bob);
  expired = await sign(alice, privateKey, now - 120);
  forged = await sign(alice, other.privateKey);
  await startDb();
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await stopDb();
});

const protectedRoutes = [
  ['get', '/api/subscriptions'],
  ['post', '/api/subscriptions'],
  ['put', '/api/subscriptions/:id'],
  ['delete', '/api/subscriptions/:id'],
  ['get', '/api/analytics/overview'],
  ['get', '/api/alerts/rules'],
  ['post', '/api/alerts/rules'],
  ['get', '/api/alerts/upcoming'],
  ['get', '/api/gmail/auth'],
  ['get', '/api/gmail/status'],
  ['post', '/api/gmail/disconnect'],
  ['get', '/api/gmail/emails'],
  ['post', '/api/gmail/parse'],
  ['post', '/api/gmail/save'],
];

describe('Protected routes', () => {
  it.each(protectedRoutes)('%s %s rejects missing, forged and expired credentials', async (method, path) => {
    for (const [token, code] of [[null, 'UNAUTHORIZED'], [forged, 'INVALID_TOKEN'], [expired, 'TOKEN_EXPIRED']]) {
      const req = api[method](path.replace(':id', missingId)).set('x-user-id', bob);
      if (token) req.auth(token, { type: 'bearer' });
      const { body } = await req.expect(401);
      if (!path.startsWith('/api/gmail/')) expect(body.error.code).toBe(code);
    }
  });
});

function asAlice(method, path) {
  return api[method](`/api/${path}`).auth(aliceToken, { type: 'bearer' }).set('x-user-id', bob);
}

describe('Subscriptions, analytics and alerts', () => {
  let mine, theirs;
  beforeEach(async () => {
    await clearDb();
    const dates = {
      billingCycle: 'monthly',
      renewalDate: new Date(Date.now() + 86400000),
      createdAt: new Date(Date.now() - 86400000),
    };
    [mine, theirs] = await Subscription.create([
      { ...dates, userId: alice, name: 'Music', category: 'music', amount: 12 },
      { ...dates, userId: bob, name: 'Private', category: 'health', amount: 91 },
    ]);
  });

  it('lists only owned subscriptions and totals despite a spoofed user ID', async () => {
    const { body } = await asAlice('get', 'subscriptions').query({ userId: bob }).expect(200);
    expect(body.data.map(s => s._id)).toEqual([mine.id]);
    expect(body.meta).toMatchObject({ monthlySpend: 12, yearlySpend: 144 });
  });

  it.each(['get', 'put', 'delete'])('%s hides foreign IDs like absent IDs and preserves the record', async method => {
    // GET by ID is currently unrouted. Only compare bodies for the two registered mutations.
    const attempt = id => {
      const req = asAlice(method, `subscriptions/${id}`);
      return method === 'put' ? req.send({ name: 'Changed', userId: alice }) : req;
    };
    const before = await Subscription.findById(theirs.id).lean();
    const foreign = await attempt(theirs.id).expect(404);
    const absent = await attempt(missingId).expect(404);
    if (method !== 'get') expect(foreign.body).toEqual(absent.body);
    expect(await Subscription.findById(theirs.id).lean()).toEqual(before);
  });

  it.each(['get', 'put', 'delete'])('%s rejects malformed subscription IDs', async method => {
    const res = await asAlice(method, 'subscriptions/not-an-id');
    expect([400, 404]).toContain(res.status);
  });

  it('rejects invalid creates without inserting a record', async () => {
    await asAlice('post', 'subscriptions').send({ userId: bob }).expect(400);
    expect(await Subscription.countDocuments()).toBe(2);
  });

  it('creates, updates and deletes owned records without accepting a different owner', async () => {
    const { body } = await asAlice('post', 'subscriptions').send({
      name: 'Books', amount: 8, currency: 'USD', category: 'education',
      billingCycle: 'monthly', renewalDate: mine.renewalDate, userId: bob,
    }).expect(201);
    expect(body.subscription.userId).toBe(alice);
    const path = `subscriptions/${body.subscription._id}`;
    await asAlice('put', path).send({ amount: 14, userId: bob }).expect(200);
    expect(await Subscription.findById(body.subscription._id)).toMatchObject({ amount: 14, userId: alice });
    await asAlice('delete', path).expect(200);
    expect(await Subscription.findById(body.subscription._id)).toBeNull();
  });

  it('isolates analytics totals, categories and trend history', async () => {
    const { body } = await asAlice('get', 'analytics/overview').query({ userId: bob }).expect(200);
    expect(body.overview).toMatchObject({ monthlySpend: 12, yearlySpend: 144, activeCount: 1 });
    expect(body.categories).toEqual([expect.objectContaining({ category: 'music', spend: 12 })]);
    expect(body.trendSeries.at(-1).amount).toBe(12);
  });

  it('keeps personal alert rules and upcoming renewals separate', async () => {
    await AlertRule.create({ userId: bob, enabled: false, daysBefore: 7 });
    const defaults = await asAlice('get', 'alerts/rules').query({ userId: bob }).expect(200);
    expect(defaults.body.isDefault).toBe(true);
    await asAlice('post', 'alerts/rules').send({ userId: bob, daysBefore: 2 }).expect(200);
    const { body } = await asAlice('get', 'alerts/upcoming').query({ userId: bob }).expect(200);
    expect(body.windowDays).toBe(2);
    expect(body.subscriptions.map(s => s._id)).toEqual([mine.id]);
    expect(await AlertRule.findOne({ userId: bob })).toMatchObject({ daysBefore: 7, enabled: false });
  });
});

describe('Gmail isolation', () => {
  beforeEach(async () => {
    await clearDb();
    searchEmails.mockClear();
    await connectMailbox(bob);
  });

  function connectMailbox(userId) {
    return GmailToken.create({
      userId, email: userId === bob ? 'bob@example.test' : 'alice@example.test',
      accessToken: encryptToken(`${userId}-access`),
      refreshToken: encryptToken(`${userId}-refresh`),
      expiresAt: new Date(Date.now() + 3600000),
    });
  }

  it('binds the public callback to the initiating user and consumes state once', async () => {
    const auth = await asAlice('get', 'gmail/auth').query({ userId: bob }).expect(200);
    const state = new URL(auth.body.authUrl).searchParams.get('state');
    expect(state).toBeTruthy();
    const callback = () => api.get('/api/gmail/callback').query({ state, code: 'test', userId: bob });
    await callback().expect(302).expect('Location', /gmail=success/);
    await callback().expect(302).expect('Location', /invalid_state/);
    const status = await asAlice('get', 'gmail/status').query({ userId: bob }).expect(200);
    expect(status.body).toMatchObject({ connected: true, email: 'alice@example.test' });
    expect(status.body).not.toHaveProperty('accessToken');
    expect(status.body).not.toHaveProperty('refreshToken');
    await asAlice('post', 'gmail/disconnect').send({ userId: bob }).expect(200);
    expect(await GmailToken.exists({ userId: alice })).toBeNull();
    const other = await api.get('/api/gmail/status').auth(bobToken, { type: 'bearer' }).expect(200);
    expect(other.body).toMatchObject({ connected: true, email: 'bob@example.test' });
  });

  it('cannot read or disconnect another account when the requester has no connection', async () => {
    const { body } = await asAlice('get', 'gmail/status').query({ userId: bob }).expect(200);
    expect(body).toEqual({ success: true, connected: false });
    await asAlice('post', 'gmail/disconnect').send({ userId: bob }).expect(404);
    expect(await GmailToken.exists({ userId: bob })).toBeTruthy();
  });

  it.each([['get', 'emails'], ['post', 'parse'], ['post', 'save']])(
    '%s /gmail/%s cannot use another user’s mailbox', async (method, route) => {
      const scan = () => {
        const req = asAlice(method, `gmail/${route}`).query({ userId: bob });
        return method === 'post' ? req.send({ userId: bob }) : req;
      };
      const { body } = await scan().expect(400);
      expect(body.error).toMatch(/Gmail not connected/);
      expect(searchEmails).not.toHaveBeenCalled();
      await connectMailbox(alice);
      await scan().expect(200);
      expect(searchEmails.mock.calls.map(([token]) => token)).toEqual([`${alice}-access`]);
    }
  );

  it('upgrades legacy refresh tokens only for the mailbox being scanned', async () => {
    await connectMailbox(alice);
    for (const token of await GmailToken.find()) {
      token.refreshToken = token.refreshToken.replace(/^v2:/, '');
      await token.save();
    }
    const before = await GmailToken.findOne({ userId: bob }).lean();
    await asAlice('get', 'gmail/emails').query({ userId: bob }).expect(200);
    const mine = await GmailToken.findOne({ userId: alice });
    expect(mine.refreshToken).toMatch(/^v2:/);
    expect(decryptToken(mine.refreshToken)).toBe(`${alice}-refresh`);
    expect(await GmailToken.findOne({ userId: bob }).lean()).toEqual(before);
  });

  it('deduplicates Gmail candidates per user even when message IDs match', async () => {
    const email = { messageId: 'shared', vendorName: 'Books', parsed: true, confidenceScore: 90 };
    const save = token => api.post('/api/gmail/save').auth(token, { type: 'bearer' })
      .send({ userId: bob, parsedEmails: [{ ...email, userId: bob }] }).expect(200);
    expect((await save(bobToken)).body.saved).toBe(1);
    expect((await save(aliceToken)).body.saved).toBe(1);
    expect((await save(aliceToken)).body.skipped).toBe(1);
    const candidates = await SubscriptionCandidate.find({ messageId: email.messageId });
    expect(candidates.map(c => c.userId).sort()).toEqual([alice, bob]);
  });
});
