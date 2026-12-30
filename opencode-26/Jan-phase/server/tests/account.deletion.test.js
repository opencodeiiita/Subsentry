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

const USER_A = 'user_purge_alice';
const USER_B = 'user_purge_bob';
const tokens = {};

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(publicKey));
  vi.stubEnv('CLERK_SECRET_KEY', undefined);
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  vi.stubEnv('CLERK_CLOCK_SKEW_MS', '5000');
  await startDb();

  const now = Math.floor(Date.now() / 1000);
  const sign = (sub) =>
    new SignJWT({ azp: 'http://localhost:3000' })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
      .setIssuer('https://clerk.example.com')
      .setSubject(sub)
      .setIssuedAt(now - 60)
      .setExpirationTime(now + 600)
      .sign(privateKey);

  tokens[USER_A] = await sign(USER_A);
  tokens[USER_B] = await sign(USER_B);
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await stopDb();
});

beforeEach(async () => {
  await Promise.all([
    Subscription.deleteMany({}),
    GmailToken.deleteMany({}),
    SubscriptionCandidate.deleteMany({}),
    IgnoredEmail.deleteMany({}),
    OAuthState.deleteMany({}),
    AlertRule.deleteMany({}),
    NotificationLog.deleteMany({}),
  ]);
});

const authDelete = (user = USER_A) =>
  request(app).delete('/api/account/data').set('Authorization', `Bearer ${tokens[user]}`);

async function seedUserRecords(userId, prefix) {
  const renewalDate = new Date('2030-05-01T00:00:00.000Z');
  const sub = await Subscription.create({
    userId,
    name: `${prefix} Plan`,
    amount: 12,
    billingCycle: 'monthly',
    renewalDate,
  });

  await Promise.all([
    GmailToken.create({
      userId,
      email: `${prefix}@example.test`,
      accessToken: `enc-access-${prefix}`,
      refreshToken: `enc-refresh-${prefix}`,
      expiresAt: new Date(Date.now() + 3600_000),
    }),
    SubscriptionCandidate.create({
      userId,
      messageId: `msg-cand-${prefix}`,
      vendorName: `${prefix} Vendor`,
      confidenceScore: 88,
    }),
    IgnoredEmail.create({
      userId,
      messageId: `msg-ignored-${prefix}`,
    }),
    OAuthState.create({
      state: `state-${prefix}-${new mongoose.Types.ObjectId()}`,
      userId,
      expiresAt: new Date(Date.now() + 600_000),
    }),
    AlertRule.create({
      userId,
      daysBefore: 5,
      channels: ['email'],
      enabled: true,
    }),
    NotificationLog.create({
      userId,
      subscriptionId: sub._id,
      renewalDate,
      channel: 'email',
      status: 'SENT',
    }),
  ]);
}

describe('DELETE /api/account/data', () => {
  it('requires authentication and explicit DELETE confirmation without modifying data on failure', async () => {
    await request(app).delete('/api/account/data').send({ confirm: 'DELETE' }).expect(401);

    await seedUserRecords(USER_A, 'alice');

    await authDelete(USER_A).send({}).expect(400);
    await authDelete(USER_A).send({ confirm: 'delete' }).expect(400);
    await authDelete(USER_A).send({ confirm: 'YES' }).expect(400);

    expect(await Subscription.countDocuments({ userId: USER_A })).toBe(1);
    expect(await GmailToken.countDocuments({ userId: USER_A })).toBe(1);
  });

  it('purges all collections for the authenticated user, isolates other users, and is idempotent', async () => {
    await seedUserRecords(USER_A, 'alice');
    await seedUserRecords(USER_B, 'bob');

    const res = await authDelete(USER_A).send({ confirm: 'DELETE' }).expect(200);
    expect(res.body.deleted).toEqual({
      subscriptions: 1,
      gmailTokens: 1,
      candidates: 1,
      ignoredEmails: 1,
      oauthStates: 1,
      alertRules: 1,
      notificationLogs: 1,
      preferences: 0,
    });
    expect(res.body.totalDeleted).toBe(7);

    // Every User A collection is empty
    const aliceCounts = await Promise.all([
      Subscription.countDocuments({ userId: USER_A }),
      GmailToken.countDocuments({ userId: USER_A }),
      SubscriptionCandidate.countDocuments({ userId: USER_A }),
      IgnoredEmail.countDocuments({ userId: USER_A }),
      OAuthState.countDocuments({ userId: USER_A }),
      AlertRule.countDocuments({ userId: USER_A }),
      NotificationLog.countDocuments({ userId: USER_A }),
    ]);
    expect(aliceCounts).toEqual([0, 0, 0, 0, 0, 0, 0]);

    // Every User B collection remains untouched
    const bobCounts = await Promise.all([
      Subscription.countDocuments({ userId: USER_B }),
      GmailToken.countDocuments({ userId: USER_B }),
      SubscriptionCandidate.countDocuments({ userId: USER_B }),
      IgnoredEmail.countDocuments({ userId: USER_B }),
      OAuthState.countDocuments({ userId: USER_B }),
      AlertRule.countDocuments({ userId: USER_B }),
      NotificationLog.countDocuments({ userId: USER_B }),
    ]);
    expect(bobCounts).toEqual([1, 1, 1, 1, 1, 1, 1]);

    // Re-running on an already-empty account succeeds idempotently with zeros
    const repeat = await authDelete(USER_A).send({ confirm: 'DELETE' }).expect(200);
    expect(repeat.body.totalDeleted).toBe(0);
    expect(repeat.body.deleted).toEqual({
      subscriptions: 0,
      gmailTokens: 0,
      candidates: 0,
      ignoredEmails: 0,
      oauthStates: 0,
      alertRules: 0,
      notificationLogs: 0,
      preferences: 0,
    });
  });
});
