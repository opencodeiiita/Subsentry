import crypto from 'node:crypto';
import mongoose from 'mongoose';
import request from 'supertest';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createApp } from '../src/app.js';
import { Subscription } from '../src/models/Subscription.js';
import { GmailToken } from '../src/models/GmailToken.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/testDb.js';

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

function futureDate(daysAhead) {
  const d = new Date();
  d.setDate(d.getDate() + daysAhead);
  return d.toISOString();
}

describe('Backend Authorization & Multi-User Isolation Suite (#486)', () => {
  let app;
  let aliceToken;
  let bobToken;
  let expiredToken;
  let forgedToken;

  const originalEnv = {
    CLERK_JWT_KEY: process.env.CLERK_JWT_KEY,
    CLERK_SECRET_KEY: process.env.CLERK_SECRET_KEY,
    CLERK_AUTHORIZED_PARTIES: process.env.CLERK_AUTHORIZED_PARTIES,
    CLERK_CLOCK_SKEW_MS: process.env.CLERK_CLOCK_SKEW_MS,
  };

  beforeAll(async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const { privateKey: wrongPrivateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    process.env.CLERK_JWT_KEY = publicKey;
    delete process.env.CLERK_SECRET_KEY;
    process.env.CLERK_AUTHORIZED_PARTIES = 'http://localhost:3000';
    process.env.CLERK_CLOCK_SKEW_MS = '5000';

    const now = Math.floor(Date.now() / 1000);
    aliceToken = createRs256Jwt(
      {
        sub: 'user_alice',
        iss: 'http://localhost:3000',
        azp: 'http://localhost:3000',
        iat: now - 10,
        nbf: now - 10,
        exp: now + 600,
      },
      privateKey,
    );
    bobToken = createRs256Jwt(
      {
        sub: 'user_bob',
        iss: 'http://localhost:3000',
        azp: 'http://localhost:3000',
        iat: now - 10,
        nbf: now - 10,
        exp: now + 600,
      },
      privateKey,
    );
    expiredToken = createRs256Jwt(
      {
        sub: 'user_alice',
        iss: 'http://localhost:3000',
        azp: 'http://localhost:3000',
        iat: now - 600,
        nbf: now - 600,
        exp: now - 60,
      },
      privateKey,
    );
    forgedToken = createRs256Jwt(
      {
        sub: 'user_alice',
        iss: 'http://localhost:3000',
        azp: 'http://localhost:3000',
        iat: now - 10,
        nbf: now - 10,
        exp: now + 600,
      },
      wrongPrivateKey,
    );

    await connectTestDb();
    app = createApp();
  });

  beforeEach(async () => {
    await clearTestDb();
  });

  afterAll(async () => {
    await disconnectTestDb();
    for (const [key, val] of Object.entries(originalEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  });

  describe('Authentication enforcement across all 4 API route groups', () => {
    const validId = new mongoose.Types.ObjectId().toString();
    const protectedEndpoints = [
      ['get', '/api/subscriptions'],
      ['post', '/api/subscriptions'],
      ['put', `/api/subscriptions/${validId}`],
      ['delete', `/api/subscriptions/${validId}`],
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

    it('returns 401 when credentials are missing or only x-user-id is spoofed', async () => {
      for (const [method, path] of protectedEndpoints) {
        const res = await request(app)[method](path).set('x-user-id', 'user_bob');
        expect(res.status, `${method.toUpperCase()} ${path}`).toBe(401);
        expect(res.body.error?.code).toBe('UNAUTHORIZED');
      }
    });

    it('returns 401 for malformed, forged, and expired Bearer tokens', async () => {
      for (const [method, path] of protectedEndpoints) {
        const malformedRes = await request(app)[method](path).set('Authorization', 'Basic abc123');
        expect(malformedRes.status, `malformed ${method} ${path}`).toBe(401);
        expect(malformedRes.body.error?.code).toBe('INVALID_AUTH_HEADER');

        const forgedRes = await request(app)[method](path).set(
          'Authorization',
          `Bearer ${forgedToken}`,
        );
        expect(forgedRes.status, `forged ${method} ${path}`).toBe(401);
        expect(forgedRes.body.error?.code).toBe('INVALID_TOKEN');

        const expiredRes = await request(app)[method](path).set(
          'Authorization',
          `Bearer ${expiredToken}`,
        );
        expect(expiredRes.status, `expired ${method} ${path}`).toBe(401);
        expect(expiredRes.body.error?.code).toBe('TOKEN_EXPIRED');
      }
    });
  });

  describe('Subscriptions multi-user isolation & invalid ObjectId handling', () => {
    it('isolates GET /api/subscriptions and ignores spoofed userId fields on POST', async () => {
      const aliceCreate = await request(app)
        .post('/api/subscriptions')
        .set('Authorization', `Bearer ${aliceToken}`)
        .set('x-user-id', 'user_bob')
        .send({
          userId: 'user_bob',
          name: 'Netflix',
          amount: 15,
          billingCycle: 'monthly',
          category: 'entertainment',
          renewalDate: futureDate(10),
        });
      expect(aliceCreate.status).toBe(201);
      expect(aliceCreate.body.subscription.userId).toBe('user_alice');

      const bobCreate = await request(app)
        .post('/api/subscriptions')
        .set('Authorization', `Bearer ${bobToken}`)
        .send({
          name: 'Spotify',
          amount: 12,
          billingCycle: 'monthly',
          category: 'entertainment',
          renewalDate: futureDate(12),
        });
      expect(bobCreate.status).toBe(201);

      const aliceList = await request(app)
        .get('/api/subscriptions')
        .set('Authorization', `Bearer ${aliceToken}`);
      expect(aliceList.status).toBe(200);
      expect(aliceList.body.data).toHaveLength(1);
      expect(aliceList.body.data[0].name).toBe('Netflix');
      expect(aliceList.body.meta.monthlySpend).toBe(15);

      const bobList = await request(app)
        .get('/api/subscriptions')
        .set('Authorization', `Bearer ${bobToken}`);
      expect(bobList.status).toBe(200);
      expect(bobList.body.data).toHaveLength(1);
      expect(bobList.body.data[0].name).toBe('Spotify');
      expect(bobList.body.meta.monthlySpend).toBe(12);
    });

    it('blocks User A from reading, updating, or deleting User B subscriptions without leaking existence', async () => {
      const bobSub = await Subscription.create({
        userId: 'user_bob',
        name: 'GitHub Pro',
        amount: 20,
        billingCycle: 'monthly',
        category: 'productivity',
        renewalDate: futureDate(5),
      });
      const nonExistentId = new mongoose.Types.ObjectId().toString();

      // GET /:id
      const getOther = await request(app)
        .get(`/api/subscriptions/${bobSub._id}`)
        .set('Authorization', `Bearer ${aliceToken}`);
      expect([403, 404]).toContain(getOther.status);

      // PUT /:id on User B's record vs non-existent ID must return identical 404 response
      const putOther = await request(app)
        .put(`/api/subscriptions/${bobSub._id}`)
        .set('Authorization', `Bearer ${aliceToken}`)
        .send({ name: 'Hacked', amount: 999, userId: 'user_alice' });
      const putMissing = await request(app)
        .put(`/api/subscriptions/${nonExistentId}`)
        .set('Authorization', `Bearer ${aliceToken}`)
        .send({ name: 'Hacked', amount: 999 });

      expect(putOther.status).toBe(404);
      expect(putMissing.status).toBe(404);
      expect(putOther.body).toEqual(putMissing.body);

      // DELETE /:id on User B's record vs non-existent ID must return identical 404 response
      const delOther = await request(app)
        .delete(`/api/subscriptions/${bobSub._id}`)
        .set('Authorization', `Bearer ${aliceToken}`);
      const delMissing = await request(app)
        .delete(`/api/subscriptions/${nonExistentId}`)
        .set('Authorization', `Bearer ${aliceToken}`);

      expect(delOther.status).toBe(404);
      expect(delMissing.status).toBe(404);
      expect(delOther.body).toEqual(delMissing.body);

      // Verify User B's subscription is completely untouched
      const bobCheck = await request(app)
        .get('/api/subscriptions')
        .set('Authorization', `Bearer ${bobToken}`);
      expect(bobCheck.status).toBe(200);
      expect(bobCheck.body.data).toHaveLength(1);
      expect(bobCheck.body.data[0].name).toBe('GitHub Pro');
      expect(bobCheck.body.data[0].amount).toBe(20);
      expect(bobCheck.body.data[0].userId).toBe('user_bob');
    });

    it('returns 400 or 404 (never 500) for invalid MongoDB ObjectId parameters', async () => {
      const getBad = await request(app)
        .get('/api/subscriptions/not-an-id')
        .set('Authorization', `Bearer ${aliceToken}`);
      expect([400, 404]).toContain(getBad.status);

      const putBad = await request(app)
        .put('/api/subscriptions/not-an-id')
        .set('Authorization', `Bearer ${aliceToken}`)
        .send({ name: 'Updated' });
      expect([400, 404]).toContain(putBad.status);

      const delBad = await request(app)
        .delete('/api/subscriptions/not-an-id')
        .set('Authorization', `Bearer ${aliceToken}`);
      expect([400, 404]).toContain(delBad.status);
    });
  });

  describe('Analytics multi-user isolation', () => {
    it('computes overview, categories, and trends strictly from the authenticated user records', async () => {
      await Subscription.create({
        userId: 'user_alice',
        name: 'Netflix',
        amount: 15,
        billingCycle: 'monthly',
        category: 'entertainment',
        renewalDate: futureDate(8),
      });
      await Subscription.create({
        userId: 'user_bob',
        name: 'QuickBooks',
        amount: 120,
        billingCycle: 'yearly',
        category: 'finance',
        renewalDate: futureDate(15),
      });
      await Subscription.create({
        userId: 'user_bob',
        name: 'Figma',
        amount: 40,
        billingCycle: 'monthly',
        category: 'productivity',
        renewalDate: futureDate(20),
      });

      const aliceAnalytics = await request(app)
        .get('/api/analytics/overview')
        .set('Authorization', `Bearer ${aliceToken}`);
      expect(aliceAnalytics.status).toBe(200);
      expect(aliceAnalytics.body.overview.monthlySpend).toBe(15);
      expect(aliceAnalytics.body.overview.yearlySpend).toBe(180);
      expect(aliceAnalytics.body.overview.activeCount).toBe(1);
      expect(aliceAnalytics.body.categories.map((c) => c.category)).toEqual(['entertainment']);

      const bobAnalytics = await request(app)
        .get('/api/analytics/overview')
        .set('Authorization', `Bearer ${bobToken}`);
      expect(bobAnalytics.status).toBe(200);
      expect(bobAnalytics.body.overview.monthlySpend).toBe(50);
      expect(bobAnalytics.body.overview.yearlySpend).toBe(600);
      expect(bobAnalytics.body.overview.activeCount).toBe(2);
      expect(bobAnalytics.body.categories.map((c) => c.category).sort()).toEqual([
        'finance',
        'productivity',
      ]);
    });
  });

  describe('Alerts multi-user isolation', () => {
    it('isolates alert rules and upcoming renewals strictly per user', async () => {
      // Alice updates her rules (even attempting to spoof user_bob in body)
      const aliceRuleUpdate = await request(app)
        .post('/api/alerts/rules')
        .set('Authorization', `Bearer ${aliceToken}`)
        .send({ userId: 'user_bob', daysBefore: 7, channels: ['email'], enabled: true });
      expect(aliceRuleUpdate.status).toBe(200);
      expect(aliceRuleUpdate.body.daysBefore).toBe(7);

      // Bob should still see untouched defaults (daysBefore: 3)
      const bobRules = await request(app)
        .get('/api/alerts/rules')
        .set('Authorization', `Bearer ${bobToken}`);
      expect(bobRules.status).toBe(200);
      expect(bobRules.body.daysBefore).toBe(3);
      expect(bobRules.body.isDefault).toBe(true);

      // Create upcoming renewals for both users inside their windows
      await Subscription.create({
        userId: 'user_alice',
        name: 'Alice Renewing Sub',
        amount: 10,
        billingCycle: 'monthly',
        category: 'other',
        renewalDate: futureDate(2),
      });
      await Subscription.create({
        userId: 'user_bob',
        name: 'Bob Secret Renewal',
        amount: 99,
        billingCycle: 'monthly',
        category: 'other',
        renewalDate: futureDate(1),
      });

      const aliceUpcoming = await request(app)
        .get('/api/alerts/upcoming')
        .set('Authorization', `Bearer ${aliceToken}`);
      expect(aliceUpcoming.status).toBe(200);
      expect(aliceUpcoming.body.subscriptions).toHaveLength(1);
      expect(aliceUpcoming.body.subscriptions[0].name).toBe('Alice Renewing Sub');

      const bobUpcoming = await request(app)
        .get('/api/alerts/upcoming')
        .set('Authorization', `Bearer ${bobToken}`);
      expect(bobUpcoming.status).toBe(200);
      expect(bobUpcoming.body.subscriptions).toHaveLength(1);
      expect(bobUpcoming.body.subscriptions[0].name).toBe('Bob Secret Renewal');
    });
  });

  describe('Gmail multi-user isolation', () => {
    it('prevents User A from seeing or disconnecting User B Gmail connection', async () => {
      await GmailToken.create({
        userId: 'user_bob',
        email: 'bob@localhost.test',
        accessToken: 'enc:bob-access',
        refreshToken: 'enc:bob-refresh',
        expiresAt: new Date(Date.now() + 3600 * 1000),
      });

      const aliceStatus = await request(app)
        .get('/api/gmail/status')
        .set('Authorization', `Bearer ${aliceToken}`);
      expect(aliceStatus.status).toBe(200);
      expect(aliceStatus.body.connected).toBe(false);
      expect(aliceStatus.body.email).toBeUndefined();

      const aliceDisconnect = await request(app)
        .post('/api/gmail/disconnect')
        .set('Authorization', `Bearer ${aliceToken}`);
      expect(aliceDisconnect.status).toBe(404);

      const bobStatus = await request(app)
        .get('/api/gmail/status')
        .set('Authorization', `Bearer ${bobToken}`);
      expect(bobStatus.status).toBe(200);
      expect(bobStatus.body.connected).toBe(true);
      expect(bobStatus.body.email).toBe('bob@localhost.test');
    });
  });
});
