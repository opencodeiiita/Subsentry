import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { AlertRule } from '../src/models/AlertRule.js';
import { GmailToken } from '../src/models/GmailToken.js';
import { Subscription } from '../src/models/Subscription.js';
import { SubscriptionCandidate } from '../src/models/SubscriptionCandidate.js';
import { createJwtIssuer, setupTestDb } from './helpers/testDb.js';

describe('Backend Authorization & Multi-User Isolation (#486)', () => {
  const { publicKey, sign } = createJwtIssuer();
  const originalJwtKey = process.env.CLERK_JWT_KEY;
  const originalSecretKey = process.env.CLERK_SECRET_KEY;

  let db;
  let app;
  let aliceToken;
  let bobToken;
  let expiredAliceToken;

  const validSubPayload = (overrides = {}) => ({
    name: 'Netflix',
    amount: 15,
    currency: 'USD',
    billingCycle: 'monthly',
    category: 'entertainment',
    renewalDate: new Date(Date.now() + 2 * 86400 * 1000).toISOString(),
    ...overrides,
  });

  beforeEach(() => {
    process.env.CLERK_JWT_KEY = publicKey;
    delete process.env.CLERK_SECRET_KEY;
    db = setupTestDb();
    app = createApp();
    aliceToken = sign('user_alice');
    bobToken = sign('user_bob');
    expiredAliceToken = sign('user_alice', -120);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalJwtKey === undefined) delete process.env.CLERK_JWT_KEY;
    else process.env.CLERK_JWT_KEY = originalJwtKey;
    if (originalSecretKey === undefined) delete process.env.CLERK_SECRET_KEY;
    else process.env.CLERK_SECRET_KEY = originalSecretKey;
  });

  it('rejects unauthenticated, spoofed, invalid, and expired tokens across all 4 protected route groups', async () => {
    const protectedEndpoints = [
      ['get', '/api/subscriptions'],
      ['post', '/api/subscriptions'],
      ['get', '/api/alerts/rules'],
      ['post', '/api/alerts/rules'],
      ['get', '/api/alerts/upcoming'],
      ['get', '/api/analytics/overview'],
      ['get', '/api/gmail/auth'],
      ['get', '/api/gmail/status'],
      ['post', '/api/gmail/disconnect'],
      ['get', '/api/gmail/emails'],
      ['post', '/api/gmail/parse'],
      ['post', '/api/gmail/save'],
    ];

    for (const [method, endpoint] of protectedEndpoints) {
      const noCreds = await request(app)[method](endpoint).set('x-user-id', 'user_bob');
      expect(noCreds.status).toBe(401);

      const invalid = await request(app)[method](endpoint).set('Authorization', 'Bearer malformed.jwt.token');
      expect(invalid.status).toBe(401);

      const expired = await request(app)[method](endpoint).set('Authorization', `Bearer ${expiredAliceToken}`);
      expect(expired.status).toBe(401);
    }
  });

  it('isolates subscription CRUD, rejects cross-user access without ID leaks, and validates ObjectIds', async () => {
    const bobSub = db.seed(Subscription, {
      ...validSubPayload({ name: 'Bob Private Cloud', amount: 250 }),
      userId: 'user_bob',
      status: 'active',
    });

    const createRes = await request(app)
      .post('/api/subscriptions')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send(validSubPayload({ name: 'Alice Spotify', userId: 'user_bob' }));
    expect(createRes.status).toBe(201);
    expect(createRes.body.subscription.userId).toBe('user_alice');

    const listRes = await request(app)
      .get('/api/subscriptions')
      .set('Authorization', `Bearer ${aliceToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.data.map((s) => s.name)).toEqual(['Alice Spotify']);

    const crossPut = await request(app)
      .put(`/api/subscriptions/${bobSub._id}`)
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ name: 'Hacked' });
    const missingPut = await request(app)
      .put('/api/subscriptions/507f1f77bcf86cd799439011')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ name: 'Hacked' });
    expect(crossPut.status).toBe(404);
    expect(crossPut.body).toEqual(missingPut.body);

    const crossDelete = await request(app)
      .delete(`/api/subscriptions/${bobSub._id}`)
      .set('Authorization', `Bearer ${aliceToken}`);
    expect(crossDelete.status).toBe(404);
    expect(db.stores.get(Subscription).some((s) => s._id === bobSub._id && s.name === 'Bob Private Cloud')).toBe(true);

    for (const method of ['put', 'delete']) {
      const badId = await request(app)[method]('/api/subscriptions/not-an-id')
        .set('Authorization', `Bearer ${aliceToken}`)
        .send({ name: 'X' });
      expect(badId.status).toBe(400);
    }
  });

  it('scopes analytics overview and alerts strictly to the authenticated user', async () => {
    const soon = new Date(Date.now() + 2 * 86400 * 1000);
    db.seed(Subscription, { ...validSubPayload({ name: 'Alice Sub', amount: 20, category: 'music', renewalDate: soon }), userId: 'user_alice', status: 'active', isTrial: false });
    db.seed(Subscription, { ...validSubPayload({ name: 'Bob Expensive', amount: 500, category: 'finance', renewalDate: soon }), userId: 'user_bob', status: 'active', isTrial: true });

    db.seed(AlertRule, { userId: 'user_bob', daysBefore: 20, channels: ['in-app'], enabled: true });

    const analyticsRes = await request(app)
      .get('/api/analytics/overview')
      .set('Authorization', `Bearer ${aliceToken}`);
    expect(analyticsRes.status).toBe(200);
    expect(analyticsRes.body.overview).toEqual({
      monthlySpend: 20,
      yearlySpend: 240,
      activeCount: 1,
      trialCount: 0,
    });
    expect(analyticsRes.body.categories).toEqual([
      expect.objectContaining({ category: 'music', spend: 20, percentage: 100 }),
    ]);

    const aliceRules = await request(app)
      .get('/api/alerts/rules')
      .set('Authorization', `Bearer ${aliceToken}`);
    expect(aliceRules.status).toBe(200);
    expect(aliceRules.body).toMatchObject({ daysBefore: 3, isDefault: true });

    await request(app)
      .post('/api/alerts/rules')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ userId: 'user_bob', daysBefore: 5, channels: ['email'], enabled: true })
      .expect(200);
    expect(db.stores.get(AlertRule).find((r) => r.userId === 'user_bob').daysBefore).toBe(20);

    const upcomingRes = await request(app)
      .get('/api/alerts/upcoming')
      .set('Authorization', `Bearer ${aliceToken}`);
    expect(upcomingRes.status).toBe(200);
    expect(upcomingRes.body.subscriptions.map((s) => s.name)).toEqual(['Alice Sub']);

    const bobUpcoming = await request(app)
      .get('/api/alerts/upcoming')
      .set('Authorization', `Bearer ${bobToken}`);
    expect(bobUpcoming.body.subscriptions.map((s) => s.name)).toEqual(['Bob Expensive']);
  });

  it('prevents cross-user Gmail token access, disconnection, and candidate leakage', async () => {
    db.seed(GmailToken, {
      userId: 'user_bob',
      email: 'bob@example.com',
      accessToken: 'enc_a',
      refreshToken: 'enc_r',
      expiresAt: new Date(Date.now() + 3600 * 1000),
    });

    const aliceStatus = await request(app)
      .get('/api/gmail/status')
      .set('Authorization', `Bearer ${aliceToken}`);
    expect(aliceStatus.status).toBe(200);
    expect(aliceStatus.body).toEqual({ success: true, connected: false });

    const aliceDisconnect = await request(app)
      .post('/api/gmail/disconnect')
      .set('Authorization', `Bearer ${aliceToken}`);
    expect(aliceDisconnect.status).toBe(404);
    expect(db.stores.get(GmailToken).some((t) => t.userId === 'user_bob')).toBe(true);

    const aliceEmails = await request(app)
      .get('/api/gmail/emails')
      .set('Authorization', `Bearer ${aliceToken}`);
    expect(aliceEmails.status).toBe(400);

    const aliceParse = await request(app)
      .post('/api/gmail/parse')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({});
    expect(aliceParse.status).toBe(400);

    const saveRes = await request(app)
      .post('/api/gmail/save')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({
        userId: 'user_bob',
        parsedEmails: [{
          parsed: true,
          messageId: 'msg_alice_1',
          vendorName: 'Notion',
          confidenceScore: 85,
          extractedData: { amount: 10, currency: 'USD', billingCycle: 'monthly' },
          signals: ['receipt'],
        }],
      });
    expect(saveRes.status).toBe(200);
    expect(saveRes.body.saved).toBe(1);
    const saved = db.stores.get(SubscriptionCandidate);
    expect(saved).toHaveLength(1);
    expect(saved[0].userId).toBe('user_alice');
  });
});
