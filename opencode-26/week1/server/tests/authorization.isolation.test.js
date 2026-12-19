import crypto from 'node:crypto';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import app from '../src/app.js';
import { AlertRule } from '../src/models/AlertRule.js';
import { GmailToken } from '../src/models/GmailToken.js';
import { Subscription } from '../src/models/Subscription.js';
import { SubscriptionCandidate } from '../src/models/SubscriptionCandidate.js';
import { clearDb, startDb, stopDb } from './helpers/testDb.js';

// Only the two calls that would leave the machine are replaced.
vi.mock('../src/config/gmail.config.js', async (importOriginal) => ({
  ...(await importOriginal()),
  exchangeCodeForTokens: async () => ({ access_token: 'at', refresh_token: 'rt' }),
  getUserEmail: async () => 'alice@gmail.test',
}));

// Tokens go through the real attachUser middleware: real RS256 signatures, no auth mocks.
const keys = () =>
  crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
const clerk = keys();
const attacker = keys();

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
function sign(sub, { key = clerk.privateKey, expiresIn = 300 } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const input = `${b64({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })}.${b64({ sub, iat: now - 600, nbf: now - 600, exp: now + expiresIn })}`;
  return `${input}.${crypto.sign('RSA-SHA256', Buffer.from(input), key).toString('base64url')}`;
}

const ALICE = 'user_alice';
const BOB = 'user_bob';
const as = (user) => ({ Authorization: `Bearer ${sign(user)}` });
const inDays = (n) => new Date(Date.now() + n * 24 * 60 * 60 * 1000);

const makeSub = (userId, extra = {}) =>
  Subscription.create({
    userId,
    name: `${userId} plan`,
    amount: 100,
    billingCycle: 'monthly',
    category: 'other',
    renewalDate: inDays(2),
    ...extra,
  });

const makeGmail = (userId) =>
  GmailToken.create({
    userId,
    email: `${userId}@gmail.test`,
    accessToken: 'x',
    refreshToken: 'y',
    expiresAt: inDays(1),
  });

const ENDPOINTS = [
  ['get', '/api/subscriptions'],
  ['post', '/api/subscriptions'],
  ['put', '/api/subscriptions/000000000000000000000000'],
  ['delete', '/api/subscriptions/000000000000000000000000'],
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

beforeAll(async () => {
  process.env.CLERK_JWT_KEY = clerk.publicKey;
  delete process.env.CLERK_SECRET_KEY;
  delete process.env.CLERK_AUTHORIZED_PARTIES;
  process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  process.env.GOOGLE_CLIENT_ID = 'test-client';
  process.env.GOOGLE_CLIENT_SECRET = 'test-secret';
  process.env.GOOGLE_REDIRECT_URI = 'http://localhost:5000/api/gmail/callback';
  await startDb();
}, 180_000); // the first run downloads the MongoDB binary

beforeEach(clearDb);
afterAll(stopDb);

describe.each(ENDPOINTS)('%s %s without valid credentials', (method, path) => {
  const cases = [
    ['no token', {}],
    ['a malformed header', { Authorization: 'Basic abc' }],
    ['garbage as a token', { Authorization: 'Bearer not-a-jwt' }],
    ['a forged signature', { Authorization: `Bearer ${sign(ALICE, { key: attacker.privateKey })}` }],
    ['an expired token', { Authorization: `Bearer ${sign(ALICE, { expiresIn: -120 })}` }],
    ['a spoofed x-user-id', { 'x-user-id': ALICE }],
  ];

  it.each(cases)('returns 401 for %s', async (_label, headers) => {
    const res = await request(app)[method](path).set(headers);
    expect(res.status).toBe(401);
  });
});

describe('subscriptions', () => {
  it('lists and totals only the caller\'s records', async () => {
    await makeSub(ALICE, { amount: 10 });
    await makeSub(BOB, { amount: 999 });

    const res = await request(app).get('/api/subscriptions').set(as(ALICE));

    expect(res.status).toBe(200);
    expect(res.body.data.map((s) => s.userId)).toEqual([ALICE]);
    expect(res.body.meta.monthlySpend).toBe(10);
  });

  it('cannot update another user\'s record', async () => {
    const bobs = await makeSub(BOB);

    const res = await request(app)
      .put(`/api/subscriptions/${bobs.id}`)
      .set(as(ALICE))
      .send({ name: 'taken', amount: 1 });

    expect(res.status).toBe(404);
    const after = await Subscription.findById(bobs.id).lean();
    expect(after).toMatchObject({ name: `${BOB} plan`, amount: 100, userId: BOB });
  });

  it('cannot delete another user\'s record', async () => {
    const bobs = await makeSub(BOB);

    const res = await request(app).delete(`/api/subscriptions/${bobs.id}`).set(as(ALICE));

    expect(res.status).toBe(404);
    expect(await Subscription.exists({ _id: bobs.id })).toBeTruthy();
  });

  it.each(['put', 'delete'])('%s answers the same for a foreign id and a missing id', async (method) => {
    const bobs = await makeSub(BOB);
    const missingId = new mongoose.Types.ObjectId().toString();

    const foreign = await request(app)[method](`/api/subscriptions/${bobs.id}`).set(as(ALICE)).send({});
    const missing = await request(app)[method](`/api/subscriptions/${missingId}`).set(as(ALICE)).send({});

    expect([foreign.status, foreign.body]).toEqual([missing.status, missing.body]);
  });

  it.each(['put', 'delete'])('%s rejects a malformed id without a 500', async (method) => {
    const res = await request(app)[method]('/api/subscriptions/not-an-id').set(as(ALICE)).send({});
    expect([400, 404]).toContain(res.status);
  });

  it('answers 400, not 500, to an invalid new subscription', async () => {
    const res = await request(app).post('/api/subscriptions').set(as(ALICE)).send({ name: 'Netflix' });

    expect(res.status).toBe(400);
    expect(res.body.errors.map((e) => e.field)).toContain('amount');
    expect(await Subscription.countDocuments()).toBe(0);
  });

  it('ignores a userId sent in the body on create and update', async () => {
    const created = await request(app)
      .post('/api/subscriptions')
      .set(as(ALICE))
      .send({ name: 'Netflix', amount: 5, billingCycle: 'monthly', renewalDate: inDays(5), userId: BOB });
    expect(created.status).toBe(201);
    expect(created.body.subscription.userId).toBe(ALICE);

    const id = created.body.subscription._id;
    await request(app).put(`/api/subscriptions/${id}`).set(as(ALICE)).send({ userId: BOB });
    expect((await Subscription.findById(id)).userId).toBe(ALICE);
  });
});

describe('analytics and alerts', () => {
  beforeEach(async () => {
    await makeSub(ALICE, { amount: 10 });
    await makeSub(BOB, { amount: 999, isTrial: true, category: 'music' });
  });

  it('computes the overview from the caller\'s records only', async () => {
    const res = await request(app).get('/api/analytics/overview').set(as(ALICE));

    expect(res.status).toBe(200);
    expect(res.body.overview).toMatchObject({ monthlySpend: 10, activeCount: 1, trialCount: 0 });
    expect(res.body.categories.map((c) => c.category)).toEqual(['other']);
    expect(res.body.trendSeries.at(-1).amount).toBe(10);
  });

  it('lists only the caller\'s upcoming renewals', async () => {
    const res = await request(app).get('/api/alerts/upcoming').set(as(ALICE));

    expect(res.status).toBe(200);
    expect(res.body.subscriptions.map((s) => s.userId)).toEqual([ALICE]);
  });

  it('keeps alert rules separate, even with a userId in the body', async () => {
    await AlertRule.create({ userId: BOB, daysBefore: 9 });

    const mine = await request(app).get('/api/alerts/rules').set(as(ALICE));
    expect(mine.body.isDefault).toBe(true);

    await request(app).post('/api/alerts/rules').set(as(ALICE)).send({ daysBefore: 20, userId: BOB });

    expect((await AlertRule.findOne({ userId: BOB })).daysBefore).toBe(9);
    expect((await AlertRule.findOne({ userId: ALICE })).daysBefore).toBe(20);
  });
});

describe('gmail', () => {
  it('does not show or use another user\'s connection', async () => {
    await makeGmail(BOB);

    const status = await request(app).get('/api/gmail/status').set(as(ALICE));
    expect(status.body).toEqual({ success: true, connected: false });

    for (const [method, path] of [['get', '/api/gmail/emails'], ['post', '/api/gmail/parse'], ['post', '/api/gmail/save']]) {
      const res = await request(app)[method](path).set(as(ALICE)).send({});
      expect(res.status, path).toBe(400);
      expect(JSON.stringify(res.body)).not.toContain(BOB);
    }
  });

  it('disconnects only the caller', async () => {
    await makeGmail(BOB);

    const res = await request(app).post('/api/gmail/disconnect').set(as(ALICE)).send({ userId: BOB });

    expect(res.status).toBe(404);
    expect(await GmailToken.exists({ userId: BOB })).toBeTruthy();
  });

  it('links the Google account to the user who started OAuth, not to whoever opens the callback', async () => {
    const start = await request(app).get('/api/gmail/auth').set(as(ALICE));
    const state = new URL(start.body.authUrl).searchParams.get('state');

    await request(app).get('/api/gmail/callback').query({ code: 'c', state }).set(as(BOB));

    expect(await GmailToken.exists({ userId: ALICE })).toBeTruthy();
    expect(await GmailToken.exists({ userId: BOB })).toBeFalsy();
  });

  it('saves candidates under the caller, even if the payload names someone else', async () => {
    const email = { parsed: true, vendorName: 'Netflix', confidenceScore: 90, messageId: 'm1', userId: BOB };

    const res = await request(app).post('/api/gmail/save').set(as(ALICE)).send({ parsedEmails: [email], userId: BOB });

    expect(res.body.saved).toBe(1);
    expect((await SubscriptionCandidate.find().lean()).map((c) => c.userId)).toEqual([ALICE]);
  });
});
