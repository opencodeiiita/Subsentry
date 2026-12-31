import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../src/app.js';
import { AlertRule } from '../src/models/AlertRule.js';
import { GmailToken } from '../src/models/GmailToken.js';
import { IgnoredEmail } from '../src/models/IgnoredEmail.js';
import { NotificationLog } from '../src/models/NotificationLog.js';
import { OAuthState } from '../src/models/OAuthState.js';
import { Subscription } from '../src/models/Subscription.js';
import { SubscriptionCandidate } from '../src/models/SubscriptionCandidate.js';
import { startDb, stopDb } from './helpers/testDb.js';

const ALICE = 'user_alice_purge';
const BOB = 'user_bob_keep';
const tokens = {};

async function seedUser(userId, suffix) {
  const renewalDate = new Date('2027-02-15T00:00:00.000Z');
  const sub = await Subscription.create({
    userId,
    name: `Service-${suffix}`,
    amount: 9.99,
    currency: 'USD',
    billingCycle: 'monthly',
    category: 'entertainment',
    renewalDate,
    status: 'active',
  });

  await GmailToken.create({
    userId,
    email: `${suffix}@example.test`,
    accessToken: `enc-access-${suffix}`,
    refreshToken: `enc-refresh-${suffix}`,
    expiresAt: new Date(Date.now() + 3600_000),
  });

  await SubscriptionCandidate.create({
    userId,
    messageId: `msg-cand-${suffix}`,
    vendorName: `Vendor-${suffix}`,
    confidenceScore: 90,
    status: 'PENDING',
  });

  await IgnoredEmail.create({
    userId,
    messageId: `msg-ignored-${suffix}`,
  });

  await OAuthState.create({
    state: `state-${suffix}`,
    userId,
    expiresAt: new Date(Date.now() + 600_000),
  });

  await AlertRule.create({
    userId,
    daysBefore: 5,
    channels: ['email'],
    enabled: true,
  });

  await NotificationLog.create({
    userId,
    subscriptionId: sub._id,
    renewalDate,
    channel: 'email',
    status: 'SENT',
  });

  return sub;
}

async function countUserRecords(userId) {
  const [
    subscriptions,
    gmailTokens,
    subscriptionCandidates,
    ignoredEmails,
    oauthStates,
    alertRules,
    notificationLogs,
  ] = await Promise.all([
    Subscription.countDocuments({ userId }),
    GmailToken.countDocuments({ userId }),
    SubscriptionCandidate.countDocuments({ userId }),
    IgnoredEmail.countDocuments({ userId }),
    OAuthState.countDocuments({ userId }),
    AlertRule.countDocuments({ userId }),
    NotificationLog.countDocuments({ userId }),
  ]);

  return {
    subscriptions,
    gmailTokens,
    subscriptionCandidates,
    ignoredEmails,
    oauthStates,
    alertRules,
    notificationLogs,
  };
}

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const otherPair = await generateKeyPair('RS256');

  vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(publicKey));
  vi.stubEnv('CLERK_SECRET_KEY', undefined);
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  vi.stubEnv('CLERK_CLOCK_SKEW_MS', '5000');

  await startDb();

  const now = Math.floor(Date.now() / 1000);
  const sign = (sub, key, exp) =>
    new SignJWT({ azp: 'http://localhost:3000' })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
      .setIssuer('https://clerk.example.com')
      .setSubject(sub)
      .setIssuedAt(now - 120)
      .setExpirationTime(exp)
      .sign(key);

  tokens[ALICE] = await sign(ALICE, privateKey, now + 600);
  tokens[BOB] = await sign(BOB, privateKey, now + 600);
  tokens.invalid = await sign(ALICE, otherPair.privateKey, now + 600);
  tokens.expired = await sign(ALICE, privateKey, now - 60);
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await stopDb();
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await Promise.all([
    Subscription.deleteMany({}),
    GmailToken.deleteMany({}),
    SubscriptionCandidate.deleteMany({}),
    IgnoredEmail.deleteMany({}),
    OAuthState.deleteMany({}),
    AlertRule.deleteMany({}),
    NotificationLog.deleteMany({}),
  ]);
  await seedUser(ALICE, 'alice');
  await seedUser(BOB, 'bob');
});

describe('DELETE /api/account/data', () => {
  it('rejects unauthenticated, invalid, and expired requests with 401 without deleting data', async () => {
    const noAuth = await request(app).delete('/api/account/data').send({ confirm: 'DELETE' });
    expect(noAuth.status).toBe(401);

    const badSig = await request(app)
      .delete('/api/account/data')
      .set('Authorization', `Bearer ${tokens.invalid}`)
      .send({ confirm: 'DELETE' });
    expect(badSig.status).toBe(401);

    const expired = await request(app)
      .delete('/api/account/data')
      .set('Authorization', `Bearer ${tokens.expired}`)
      .send({ confirm: 'DELETE' });
    expect(expired.status).toBe(401);

    const aliceCounts = await countUserRecords(ALICE);
    expect(Object.values(aliceCounts).every((n) => n === 1)).toBe(true);
  });

  it('rejects missing or invalid confirmation payloads with 400 and preserves all data', async () => {
    const invalidPayloads = [
      undefined,
      {},
      { confirm: '' },
      { confirm: 'delete' },
      { confirm: ' DELETE ' },
      { confirm: 'YES' },
      ['DELETE'],
    ];

    for (const payload of invalidPayloads) {
      const req = request(app)
        .delete('/api/account/data')
        .set('Authorization', `Bearer ${tokens[ALICE]}`);
      const res = payload === undefined ? await req : await req.send(payload);
      expect(res.status).toBe(400);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body.success).toBe(false);
    }

    const aliceCounts = await countUserRecords(ALICE);
    const bobCounts = await countUserRecords(BOB);
    expect(Object.values(aliceCounts).every((n) => n === 1)).toBe(true);
    expect(Object.values(bobCounts).every((n) => n === 1)).toBe(true);
  });

  it('purges all 7 user-scoped collections for the authenticated user while leaving another user untouched', async () => {
    const res = await request(app)
      .delete('/api/account/data')
      .set('Authorization', `Bearer ${tokens[ALICE]}`)
      .send({ confirm: 'DELETE' });

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.success).toBe(true);
    expect(res.body.deleted).toEqual({
      subscriptions: 1,
      gmailTokens: 1,
      subscriptionCandidates: 1,
      ignoredEmails: 1,
      oauthStates: 1,
      alertRules: 1,
      notificationLogs: 1,
      userPreferences: 0,
      total: 7,
    });

    const aliceAfter = await countUserRecords(ALICE);
    const bobAfter = await countUserRecords(BOB);
    expect(Object.values(aliceAfter).every((n) => n === 0)).toBe(true);
    expect(Object.values(bobAfter).every((n) => n === 1)).toBe(true);
  });

  it('ignores client-supplied userId in body or query to prevent cross-tenant deletion', async () => {
    const res = await request(app)
      .delete(`/api/account/data?userId=${BOB}`)
      .set('Authorization', `Bearer ${tokens[ALICE]}`)
      .send({ confirm: 'DELETE', userId: BOB });

    expect(res.status).toBe(200);
    expect(res.body.deleted.total).toBe(7);

    const aliceAfter = await countUserRecords(ALICE);
    const bobAfter = await countUserRecords(BOB);
    expect(Object.values(aliceAfter).every((n) => n === 0)).toBe(true);
    expect(Object.values(bobAfter).every((n) => n === 1)).toBe(true);
  });

  it('is idempotent when re-run on an already-empty account', async () => {
    const first = await request(app)
      .delete('/api/account/data')
      .set('Authorization', `Bearer ${tokens[ALICE]}`)
      .send({ confirm: 'DELETE' });
    expect(first.status).toBe(200);
    expect(first.body.deleted.total).toBe(7);

    const second = await request(app)
      .delete('/api/account/data')
      .set('Authorization', `Bearer ${tokens[ALICE]}`)
      .send({ confirm: 'DELETE' });
    expect(second.status).toBe(200);
    expect(second.body.success).toBe(true);
    expect(second.body.deleted).toEqual({
      subscriptions: 0,
      gmailTokens: 0,
      subscriptionCandidates: 0,
      ignoredEmails: 0,
      oauthStates: 0,
      alertRules: 0,
      notificationLogs: 0,
      userPreferences: 0,
      total: 0,
    });

    const bobAfter = await countUserRecords(BOB);
    expect(Object.values(bobAfter).every((n) => n === 1)).toBe(true);
  });

  it('also purges optional UserPreference model when registered without affecting other users', async () => {
    const prefSchema = new mongoose.Schema({ userId: String, displayCurrency: String });
    const UserPreference = mongoose.model('UserPreference', prefSchema);
    try {
      await UserPreference.create({ userId: ALICE, displayCurrency: 'INR' });
      await UserPreference.create({ userId: BOB, displayCurrency: 'EUR' });

      const res = await request(app)
        .delete('/api/account/data')
        .set('Authorization', `Bearer ${tokens[ALICE]}`)
        .send({ confirm: 'DELETE' });

      expect(res.status).toBe(200);
      expect(res.body.deleted.userPreferences).toBe(1);
      expect(res.body.deleted.total).toBe(8);
      expect(await UserPreference.countDocuments({ userId: ALICE })).toBe(0);
      expect(await UserPreference.countDocuments({ userId: BOB })).toBe(1);
    } finally {
      await UserPreference.deleteMany({});
      delete mongoose.models.UserPreference;
      delete mongoose.connection.models.UserPreference;
    }
  });

  it('returns 500 on transient delete error and safely completes on retry', async () => {
    const spy = vi
      .spyOn(NotificationLog, 'deleteMany')
      .mockRejectedValueOnce(new Error('Simulated transient DB error'));

    const failed = await request(app)
      .delete('/api/account/data')
      .set('Authorization', `Bearer ${tokens[ALICE]}`)
      .send({ confirm: 'DELETE' });
    expect(failed.status).toBe(500);
    expect(spy).toHaveBeenCalledTimes(1);

    // Retry must succeed cleanly and finish purging remaining docs.
    const retried = await request(app)
      .delete('/api/account/data')
      .set('Authorization', `Bearer ${tokens[ALICE]}`)
      .send({ confirm: 'DELETE' });
    expect(retried.status).toBe(200);
    expect(retried.body.success).toBe(true);
    expect(retried.body.deleted.notificationLogs).toBe(1);

    const aliceAfter = await countUserRecords(ALICE);
    const bobAfter = await countUserRecords(BOB);
    expect(Object.values(aliceAfter).every((n) => n === 0)).toBe(true);
    expect(Object.values(bobAfter).every((n) => n === 1)).toBe(true);
  });
});
