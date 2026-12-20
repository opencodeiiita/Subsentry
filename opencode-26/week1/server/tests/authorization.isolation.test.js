import crypto from 'node:crypto';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../src/app.js';
import { encryptToken } from '../src/config/gmail.config.js';
import { SUBSCRIPTION_STATUS } from '../src/constants/subscription.constants.js';
import { AlertRule } from '../src/models/AlertRule.js';
import { GmailToken } from '../src/models/GmailToken.js';
import { Subscription } from '../src/models/Subscription.js';
import { SubscriptionCandidate } from '../src/models/SubscriptionCandidate.js';
import { clearTestDb, setupTestDb, teardownTestDb } from './helpers/testDb.js';

function base64Url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(JSON.stringify(input));
  return buf
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function createRs256Jwt(payload, privateKey) {
  const header = { alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' };
  const signingInput = `${base64Url(header)}.${base64Url(payload)}`;
  const signature = crypto
    .sign('RSA-SHA256', Buffer.from(signingInput), privateKey)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  return `${signingInput}.${signature}`;
}

describe('Backend Authorization & Multi-User Isolation (#486)', () => {
  const savedEnv = {};
  let clerkPrivateKey;
  let wrongPrivateKey;
  let tokenUserA;
  let tokenUserB;
  let expiredTokenA;
  let forgedTokenA;

  beforeAll(async () => {
    for (const key of [
      'TOKEN_ENCRYPTION_KEY',
      'CLERK_JWT_KEY',
      'CLERK_SECRET_KEY',
      'CLERK_AUTHORIZED_PARTIES',
      'CLIENT_URL',
    ]) {
      savedEnv[key] = process.env[key];
    }

    const validPair = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const wrongPair = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    clerkPrivateKey = validPair.privateKey;
    wrongPrivateKey = wrongPair.privateKey;

    process.env.CLERK_JWT_KEY = validPair.publicKey;
    delete process.env.CLERK_SECRET_KEY;
    delete process.env.CLERK_AUTHORIZED_PARTIES;
    process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
    process.env.CLIENT_URL = 'http://localhost:3000';

    const now = Math.floor(Date.now() / 1000);
    tokenUserA = createRs256Jwt(
      { sub: 'user_a', iss: 'https://clerk.example.com', iat: now - 10, nbf: now - 10, exp: now + 600 },
      clerkPrivateKey
    );
    tokenUserB = createRs256Jwt(
      { sub: 'user_b', iss: 'https://clerk.example.com', iat: now - 10, nbf: now - 10, exp: now + 600 },
      clerkPrivateKey
    );
    expiredTokenA = createRs256Jwt(
      { sub: 'user_a', iss: 'https://clerk.example.com', iat: now - 600, nbf: now - 600, exp: now - 120 },
      clerkPrivateKey
    );
    forgedTokenA = createRs256Jwt(
      { sub: 'user_a', iss: 'https://clerk.example.com', iat: now - 10, exp: now + 600 },
      wrongPrivateKey
    );
  });

  beforeEach(async () => {
    await setupTestDb();
    await clearTestDb();
  });

  afterEach(async () => {
    await clearTestDb();
    await teardownTestDb();
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it('rejects unauthenticated, spoofed x-user-id, malformed, forged, and expired tokens across all 4 route groups', async () => {
    const sampleId = new mongoose.Types.ObjectId().toString();
    const endpoints = [
      ['get', '/api/subscriptions'],
      ['post', '/api/subscriptions'],
      ['put', `/api/subscriptions/${sampleId}`],
      ['delete', `/api/subscriptions/${sampleId}`],
      ['get', '/api/gmail/auth'],
      ['get', '/api/gmail/status'],
      ['post', '/api/gmail/disconnect'],
      ['get', '/api/gmail/emails'],
      ['post', '/api/gmail/parse'],
      ['post', '/api/gmail/save'],
      ['get', '/api/analytics/overview'],
      ['get', '/api/alerts/rules'],
      ['post', '/api/alerts/rules'],
      ['get', '/api/alerts/upcoming'],
    ];

    for (const [method, path] of endpoints) {
      const noAuth = await request(app)[method](path).set('x-user-id', 'user_b');
      expect(noAuth.status).toBe(401);
      expect(noAuth.body.error.code).toBe('UNAUTHORIZED');

      const malformed = await request(app)[method](path).set('Authorization', 'Basic abc123');
      expect(malformed.status).toBe(401);
      expect(malformed.body.error.code).toBe('INVALID_AUTH_HEADER');

      const forged = await request(app)
        [method](path)
        .set('Authorization', `Bearer ${forgedTokenA}`)
        .set('x-user-id', 'user_b');
      expect(forged.status).toBe(401);
      expect(forged.body.error.code).toBe('INVALID_TOKEN');

      const expired = await request(app)
        [method](path)
        .set('Authorization', `Bearer ${expiredTokenA}`);
      expect(expired.status).toBe(401);
      expect(expired.body.error.code).toBe('TOKEN_EXPIRED');
    }
  });

  it('prevents cross-user subscription read, update, delete, userId spoofing, and ID-existence leaks', async () => {
    const futureRenewal = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

    const createARes = await request(app)
      .post('/api/subscriptions')
      .set('Authorization', `Bearer ${tokenUserA}`)
      .send({
        userId: 'user_b', // Attempted owner spoofing in payload must be ignored
        name: 'Netflix',
        amount: 15,
        billingCycle: 'monthly',
        category: 'entertainment',
        renewalDate: futureRenewal,
      });
    expect(createARes.status).toBe(201);
    expect(createARes.body.subscription.userId).toBe('user_a');

    const createBRes = await request(app)
      .post('/api/subscriptions')
      .set('Authorization', `Bearer ${tokenUserB}`)
      .send({
        name: 'Figma Pro',
        amount: 45,
        billingCycle: 'monthly',
        category: 'productivity',
        renewalDate: futureRenewal,
      });
    expect(createBRes.status).toBe(201);
    const userBSubId = createBRes.body.subscription._id;

    // Listing as User A only shows User A's subscription and spend
    const listARes = await request(app)
      .get('/api/subscriptions')
      .set('Authorization', `Bearer ${tokenUserA}`);
    expect(listARes.status).toBe(200);
    expect(listARes.body.data).toHaveLength(1);
    expect(listARes.body.data[0].name).toBe('Netflix');
    expect(listARes.body.meta.monthlySpend).toBe(15);

    // User A trying to GET, PUT, or DELETE User B's subscription ID fails without mutating it
    const getBAsARes = await request(app)
      .get(`/api/subscriptions/${userBSubId}`)
      .set('Authorization', `Bearer ${tokenUserA}`);
    expect(getBAsARes.status).toBe(404);

    const nonexistentId = new mongoose.Types.ObjectId().toString();

    const putBAsARes = await request(app)
      .put(`/api/subscriptions/${userBSubId}`)
      .set('Authorization', `Bearer ${tokenUserA}`)
      .send({ name: 'Hacked', amount: 1 });
    const putMissingRes = await request(app)
      .put(`/api/subscriptions/${nonexistentId}`)
      .set('Authorization', `Bearer ${tokenUserA}`)
      .send({ name: 'Hacked', amount: 1 });

    expect(putBAsARes.status).toBe(404);
    expect(putMissingRes.status).toBe(404);
    expect(putBAsARes.body).toEqual(putMissingRes.body);

    const delBAsARes = await request(app)
      .delete(`/api/subscriptions/${userBSubId}`)
      .set('Authorization', `Bearer ${tokenUserA}`);
    const delMissingRes = await request(app)
      .delete(`/api/subscriptions/${nonexistentId}`)
      .set('Authorization', `Bearer ${tokenUserA}`);

    expect(delBAsARes.status).toBe(404);
    expect(delMissingRes.status).toBe(404);
    expect(delBAsARes.body).toEqual(delMissingRes.body);

    // User B updating their own subscription cannot reassign userId to User A
    const putOwnRes = await request(app)
      .put(`/api/subscriptions/${userBSubId}`)
      .set('Authorization', `Bearer ${tokenUserB}`)
      .send({ userId: 'user_a', amount: 55 });
    expect(putOwnRes.status).toBe(200);
    expect(putOwnRes.body.subscription.userId).toBe('user_b');

    // Confirm User B's subscription was updated only for User B, and User A still sees only User A's
    const listAAfterRes = await request(app)
      .get('/api/subscriptions')
      .set('Authorization', `Bearer ${tokenUserA}`);
    expect(listAAfterRes.body.data).toHaveLength(1);
    expect(listAAfterRes.body.data[0].name).toBe('Netflix');

    const listBRes = await request(app)
      .get('/api/subscriptions')
      .set('Authorization', `Bearer ${tokenUserB}`);
    expect(listBRes.status).toBe(200);
    expect(listBRes.body.data).toHaveLength(1);
    expect(listBRes.body.data[0].name).toBe('Figma Pro');
    expect(listBRes.body.data[0].amount).toBe(55);
  });

  it('returns 400 (never 500) for invalid ObjectId params on subscription routes', async () => {
    const putInvalid = await request(app)
      .put('/api/subscriptions/not-an-id')
      .set('Authorization', `Bearer ${tokenUserA}`)
      .send({ name: 'Updated' });
    expect(putInvalid.status).toBe(400);

    const deleteInvalid = await request(app)
      .delete('/api/subscriptions/not-an-id')
      .set('Authorization', `Bearer ${tokenUserA}`);
    expect(deleteInvalid.status).toBe(400);
  });

  it('isolates analytics overview metrics and category breakdowns per user', async () => {
    const renewal = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);

    await Subscription.create({
      userId: 'user_a',
      name: 'Spotify',
      amount: 10,
      billingCycle: 'monthly',
      category: 'music',
      renewalDate: renewal,
      isTrial: false,
      status: SUBSCRIPTION_STATUS.ACTIVE,
    });
    await Subscription.create({
      userId: 'user_b',
      name: 'Adobe CC',
      amount: 1200,
      billingCycle: 'yearly',
      category: 'productivity',
      renewalDate: renewal,
      isTrial: true,
      status: SUBSCRIPTION_STATUS.ACTIVE,
    });

    const resA = await request(app)
      .get('/api/analytics/overview')
      .set('Authorization', `Bearer ${tokenUserA}`);
    expect(resA.status).toBe(200);
    expect(resA.body.overview).toEqual({
      monthlySpend: 10,
      yearlySpend: 120,
      activeCount: 1,
      trialCount: 0,
    });
    expect(resA.body.categories.map((c) => c.category)).toEqual(['music']);
    expect(resA.body.trendSeries.at(-1).amount).toBe(10);

    const resB = await request(app)
      .get('/api/analytics/overview')
      .set('Authorization', `Bearer ${tokenUserB}`);
    expect(resB.status).toBe(200);
    expect(resB.body.overview).toEqual({
      monthlySpend: 100,
      yearlySpend: 1200,
      activeCount: 1,
      trialCount: 1,
    });
    expect(resB.body.categories.map((c) => c.category)).toEqual(['productivity']);
  });

  it('isolates alert rules and upcoming renewal alerts per user and validates inputs cleanly', async () => {
    const inOneDay = new Date(Date.now() + 1 * 24 * 60 * 60 * 1000);
    const inTwoDays = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
    const inTenDays = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);

    // User B configures 14-day window and owns two upcoming renewals
    const ruleBRes = await request(app)
      .post('/api/alerts/rules')
      .set('Authorization', `Bearer ${tokenUserB}`)
      .send({ daysBefore: 14, channels: ['in-app'], enabled: true });
    expect(ruleBRes.status).toBe(200);

    await Subscription.create({
      userId: 'user_a',
      name: 'UserA Soon',
      amount: 12,
      billingCycle: 'monthly',
      category: 'other',
      renewalDate: inOneDay,
      status: SUBSCRIPTION_STATUS.ACTIVE,
    });
    await Subscription.create({
      userId: 'user_b',
      name: 'UserB Soon',
      amount: 25,
      billingCycle: 'monthly',
      category: 'other',
      renewalDate: inTwoDays,
      status: SUBSCRIPTION_STATUS.ACTIVE,
    });
    await Subscription.create({
      userId: 'user_b',
      name: 'UserB Later',
      amount: 35,
      billingCycle: 'monthly',
      category: 'other',
      renewalDate: inTenDays,
      status: SUBSCRIPTION_STATUS.ACTIVE,
    });

    // User A still sees default rule (never User B's rule)
    const ruleARes = await request(app)
      .get('/api/alerts/rules')
      .set('Authorization', `Bearer ${tokenUserA}`);
    expect(ruleARes.status).toBe(200);
    expect(ruleARes.body.isDefault).toBe(true);
    expect(ruleARes.body.daysBefore).toBe(3);

    // User A's upcoming renewals only contain User A's record
    const upcomingARes = await request(app)
      .get('/api/alerts/upcoming')
      .set('Authorization', `Bearer ${tokenUserA}`);
    expect(upcomingARes.status).toBe(200);
    expect(upcomingARes.body.subscriptions.map((s) => s.name)).toEqual(['UserA Soon']);

    // User B's upcoming renewals only contain User B's records
    const upcomingBRes = await request(app)
      .get('/api/alerts/upcoming')
      .set('Authorization', `Bearer ${tokenUserB}`);
    expect(upcomingBRes.status).toBe(200);
    expect(upcomingBRes.body.subscriptions.map((s) => s.name)).toEqual(['UserB Soon', 'UserB Later']);

    // Invalid daysBefore (including falsy 0) and invalid channels return 400, never 500
    for (const badBody of [
      { daysBefore: 0 },
      { daysBefore: 31 },
      { daysBefore: 'invalid' },
      { channels: ['sms'] },
      { enabled: 'yes' },
    ]) {
      const badRes = await request(app)
        .post('/api/alerts/rules')
        .set('Authorization', `Bearer ${tokenUserA}`)
        .send(badBody);
      expect(badRes.status).toBe(400);
    }

    const storedRulesB = await AlertRule.findOne({ userId: 'user_b' });
    expect(storedRulesB.daysBefore).toBe(14);
  });

  it('isolates Gmail tokens and saved subscription candidates per user', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await GmailToken.findOneAndUpdate(
      { userId: 'user_b' },
      {
        userId: 'user_b',
        email: 'userb@example.com',
        accessToken: encryptToken('ya29.userb-access'),
        refreshToken: encryptToken('1//userb-refresh'),
        expiresAt: new Date(Date.now() + 3600 * 1000),
        connectedAt: new Date(),
      },
      { upsert: true, new: true }
    );

    // User A cannot see User B's Gmail status or disconnect User B's token
    const statusARes = await request(app)
      .get('/api/gmail/status')
      .set('Authorization', `Bearer ${tokenUserA}`);
    expect(statusARes.status).toBe(200);
    expect(statusARes.body).toEqual({ success: true, connected: false });

    const disconnectARes = await request(app)
      .post('/api/gmail/disconnect')
      .set('Authorization', `Bearer ${tokenUserA}`);
    expect(disconnectARes.status).toBe(404);

    const statusBRes = await request(app)
      .get('/api/gmail/status')
      .set('Authorization', `Bearer ${tokenUserB}`);
    expect(statusBRes.status).toBe(200);
    expect(statusBRes.body.connected).toBe(true);
    expect(statusBRes.body.email).toBe('userb@example.com');

    // User A cannot fetch, parse, or save using User B's Gmail connection
    const emailsARes = await request(app)
      .get('/api/gmail/emails')
      .set('Authorization', `Bearer ${tokenUserA}`);
    expect(emailsARes.status).toBe(400);

    const parseARes = await request(app)
      .post('/api/gmail/parse')
      .set('Authorization', `Bearer ${tokenUserA}`)
      .send({});
    expect(parseARes.status).toBe(400);

    // Saving parsed candidates scopes strictly to req.user.id even if payload carries userId
    const saveARes = await request(app)
      .post('/api/gmail/save')
      .set('Authorization', `Bearer ${tokenUserA}`)
      .send({
        parsedEmails: [
          {
            userId: 'user_b',
            parsed: true,
            messageId: 'msg-shared-1',
            vendorName: 'Notion',
            confidenceScore: 90,
            extractedData: { amount: 10, currency: 'USD', billingCycle: 'monthly' },
          },
        ],
      });
    expect(saveARes.status).toBe(200);
    expect(saveARes.body.saved).toBe(1);

    const candidateForA = await SubscriptionCandidate.findOne({ userId: 'user_a', messageId: 'msg-shared-1' });
    const candidateForB = await SubscriptionCandidate.findOne({ userId: 'user_b', messageId: 'msg-shared-1' });
    expect(candidateForA).not.toBeNull();
    expect(candidateForB).toBeNull();

    // User B saving the same messageId works independently without colliding with User A
    const saveBRes = await request(app)
      .post('/api/gmail/save')
      .set('Authorization', `Bearer ${tokenUserB}`)
      .send({
        parsedEmails: [
          {
            parsed: true,
            messageId: 'msg-shared-1',
            vendorName: 'Notion',
            confidenceScore: 90,
            extractedData: { amount: 10, currency: 'USD', billingCycle: 'monthly' },
          },
        ],
      });
    expect(saveBRes.status).toBe(200);
    expect(saveBRes.body.saved).toBe(1);
    expect(await SubscriptionCandidate.findOne({ userId: 'user_b', messageId: 'msg-shared-1' })).not.toBeNull();
  });
});
