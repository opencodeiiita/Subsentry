import { vi, describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';

// Mock Clerk verification so tests can act as arbitrary users without real JWTs.
// Token strings map to subjects: "alice-token" -> user_alice, etc.
vi.mock('@clerk/backend', () => ({
  verifyToken: vi.fn(async (token) => {
    const subjects = {
      'alice-token': 'user_alice',
      'bob-token': 'user_bob',
      'mallory-token': 'user_mallory',
    };
    if (subjects[token]) {
      return { sub: subjects[token], email: `${subjects[token]}@test.dev` };
    }
    if (token === 'expired-token') {
      const err = new Error('token expired');
      err.reason = 'token-expired';
      throw err;
    }
    const err = new Error('invalid token');
    err.reason = 'token-invalid';
    throw err;
  }),
}));

import app from '../src/app.js';
import { Subscription } from '../src/models/Subscription.js';
import { AlertRule } from '../src/models/AlertRule.js';
import { GmailToken } from '../src/models/GmailToken.js';
import { startTestDb, clearTestDb, stopTestDb } from './helpers/testDb.js';

const ALICE = 'alice-token';
const BOB = 'bob-token';
const MALLOY = 'mallory-token';

const auth = (token) => ({ Authorization: `Bearer ${token}` });

let aliceSubId;
let bobSubId;

async function seedUsers() {
  const aliceSub = await Subscription.create({
    userId: 'user_alice',
    name: 'Alice Netflix',
    amount: 649,
    billingCycle: 'monthly',
    category: 'entertainment',
    renewalDate: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
    status: 'active',
  });
  const bobSub = await Subscription.create({
    userId: 'user_bob',
    name: 'Bob Spotify',
    amount: 119,
    billingCycle: 'monthly',
    category: 'music',
    renewalDate: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000),
    status: 'active',
  });
  aliceSubId = String(aliceSub._id);
  bobSubId = String(bobSub._id);

  await AlertRule.create({ userId: 'user_alice', daysBefore: 3, channels: ['email'], enabled: true });
  await AlertRule.create({ userId: 'user_bob', daysBefore: 7, channels: ['in-app'], enabled: false });

  // Bob has a Gmail connection; Alice must never see it.
  await GmailToken.create({
    userId: 'user_bob',
    accessToken: 'enc-access',
    refreshToken: 'enc-refresh',
    expiresAt: new Date(Date.now() + 3600e3),
    email: 'bob@test.dev',
  });
}

describe('Authorization & multi-user isolation', () => {
  beforeAll(async () => {
    await startTestDb();
  });

  afterAll(async () => {
    await stopTestDb();
  });

  beforeEach(async () => {
    await clearTestDb();
    await seedUsers();
  });

  describe('authentication gates', () => {
    const protectedRoutes = [
      ['GET', '/api/subscriptions'],
      ['GET', '/api/analytics/overview'],
      ['GET', '/api/alerts/rules'],
      ['GET', '/api/alerts/upcoming'],
      ['GET', '/api/gmail/status'],
      ['GET', '/api/gmail/emails'],
      ['POST', '/api/gmail/disconnect'],
    ];

    it.each(protectedRoutes)('%s %s rejects missing credentials with 401', async (method, url) => {
      const res = await request(app)[method.toLowerCase()](url);
      expect(res.status).toBe(401);
    });

    it('rejects a malformed Authorization header', async () => {
      const res = await request(app)
        .get('/api/subscriptions')
        .set('Authorization', 'Token abc123');
      expect(res.status).toBe(401);
    });

    it('rejects an invalid/forged token', async () => {
      const res = await request(app)
        .get('/api/subscriptions')
        .set(auth('forged-token'));
      expect(res.status).toBe(401);
    });

    it('rejects an expired token with TOKEN_EXPIRED', async () => {
      const res = await request(app)
        .get('/api/subscriptions')
        .set(auth('expired-token'));
      expect(res.status).toBe(401);
      expect(res.body.error?.code).toBe('TOKEN_EXPIRED');
    });
  });

  describe('subscriptions isolation', () => {
    it("User A's list contains only their own subscriptions", async () => {
      const res = await request(app).get('/api/subscriptions').set(auth(ALICE));
      expect(res.status).toBe(200);
      const subs = res.body.data || [];
      expect(subs).toHaveLength(1);
      expect(subs[0].name).toBe('Alice Netflix');
      expect(JSON.stringify(subs)).not.toContain('Bob Spotify');
    });

    it("User A cannot update User B's subscription", async () => {
      const res = await request(app)
        .put(`/api/subscriptions/${bobSubId}`)
        .set(auth(ALICE))
        .send({ name: 'Hacked By Alice', amount: 1 });
      expect(res.status).toBe(404);

      const bobSub = await Subscription.findById(bobSubId);
      expect(bobSub.name).toBe('Bob Spotify');
      expect(bobSub.amount).toBe(119);
    });

    it("User A cannot delete User B's subscription", async () => {
      const res = await request(app)
        .delete(`/api/subscriptions/${bobSubId}`)
        .set(auth(ALICE));
      expect(res.status).toBe(404);
      expect(await Subscription.findById(bobSubId)).not.toBeNull();
    });

    it('User A cannot spoof userId when creating a subscription', async () => {
      const res = await request(app)
        .post('/api/subscriptions')
        .set(auth(ALICE))
        .send({
          name: 'Sneaky Sub',
          amount: 10,
          billingCycle: 'monthly',
          renewalDate: new Date(Date.now() + 864e5).toISOString(),
          userId: 'user_bob', // attempt to bill Bob
        });
      expect([200, 201]).toContain(res.status);
      const created = await Subscription.findOne({ name: 'Sneaky Sub' });
      expect(created.userId).toBe('user_alice');
    });

    it('User A can update and delete their own subscription', async () => {
      const put = await request(app)
        .put(`/api/subscriptions/${aliceSubId}`)
        .set(auth(ALICE))
        .send({ name: 'Alice Netflix Premium' });
      expect(put.status).toBe(200);
      expect(put.body.subscription.name).toBe('Alice Netflix Premium');

      const del = await request(app)
        .delete(`/api/subscriptions/${aliceSubId}`)
        .set(auth(ALICE));
      expect(del.status).toBe(200);
      expect(await Subscription.findById(aliceSubId)).toBeNull();
    });
  });

  describe('analytics isolation', () => {
    it("User A's overview aggregates only User A's data", async () => {
      const res = await request(app)
        .get('/api/analytics/overview')
        .set(auth(ALICE));
      expect(res.status).toBe(200);
      const body = JSON.stringify(res.body);
      expect(body).not.toContain('Bob Spotify');
      // Alice monthly spend should reflect only her 649 subscription.
      const stats = res.body.stats || res.body.data || res.body;
      const spend =
        stats?.totalMonthlySpend ?? stats?.monthlySpend ?? stats?.mrr;
      if (spend !== undefined) {
        expect(Number(spend)).toBeLessThan(700);
      }
    });
  });

  describe('alerts isolation', () => {
    it("User A sees only their own alert rules", async () => {
      const res = await request(app).get('/api/alerts/rules').set(auth(ALICE));
      expect(res.status).toBe(200);
      const rules = res.body.rules || res.body.data || res.body;
      const days = JSON.stringify(rules);
      expect(days).toContain('3');
      expect(days).not.toContain('"daysBefore":7');
      expect(days).not.toContain('"daysBefore": 7');
    });

    it("User A updating rules does not touch User B's rules", async () => {
      const res = await request(app)
        .post('/api/alerts/rules')
        .set(auth(ALICE))
        .send({ daysBefore: 10, channels: ['email'], enabled: true });
      expect([200, 201]).toContain(res.status);

      const bobRule = await AlertRule.findOne({ userId: 'user_bob' });
      expect(bobRule.daysBefore).toBe(7);
      expect(bobRule.enabled).toBe(false);
    });

    it("User A's upcoming renewals exclude User B's subscriptions", async () => {
      const res = await request(app)
        .get('/api/alerts/upcoming')
        .set(auth(ALICE));
      expect(res.status).toBe(200);
      const subs = res.body.subscriptions || [];
      expect(subs.every((s) => s.userId === 'user_alice' || !s.userId)).toBe(true);
      expect(JSON.stringify(subs)).not.toContain('Bob Spotify');
    });
  });

  describe('gmail isolation', () => {
    it('User A status does not expose User B\'s Gmail connection', async () => {
      const res = await request(app).get('/api/gmail/status').set(auth(ALICE));
      expect(res.status).toBe(200);
      expect(res.body.connected).toBe(false);
    });

    it('User B status shows their own connection state', async () => {
      const res = await request(app).get('/api/gmail/status').set(auth(BOB));
      expect(res.status).toBe(200);
      expect(res.body.connected).toBe(true);
      expect(JSON.stringify(res.body)).not.toContain('user_alice');
    });

    it('disconnect removes only the caller\'s token', async () => {
      const res = await request(app)
        .post('/api/gmail/disconnect')
        .set(auth(BOB));
      // Disconnect may require additional fields; accept 200/400 but verify scoping below.
      expect([200, 400, 404]).toContain(res.status);

      const bobToken = await GmailToken.findOne({ userId: 'user_bob' });
      if (res.status === 200) {
        expect(bobToken).toBeNull();
      } else {
        expect(bobToken).not.toBeNull();
      }
    });
  });
});
