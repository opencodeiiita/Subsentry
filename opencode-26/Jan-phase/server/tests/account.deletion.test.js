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
const BOB = 'user_bob_preserve';
const CHARLIE = 'user_charlie_empty';
const ENDPOINT = '/api/account/data';
const tokens = {};

const ALL_MODELS = [
  Subscription,
  GmailToken,
  SubscriptionCandidate,
  IgnoredEmail,
  OAuthState,
  AlertRule,
  NotificationLog,
];

async function seedUserData(userId, suffix) {
  const renewalDate = new Date('2030-06-15T00:00:00.000Z');
  const sub1 = await Subscription.create({
    userId,
    name: `Netflix-${suffix}`,
    amount: 15.99,
    currency: 'USD',
    billingCycle: 'monthly',
    category: 'entertainment',
    renewalDate,
    source: 'manual',
    status: 'active',
  });
  const sub2 = await Subscription.create({
    userId,
    name: `Spotify-${suffix}`,
    amount: 9.99,
    currency: 'USD',
    billingCycle: 'monthly',
    category: 'music',
    renewalDate,
    source: 'gmail',
    status: 'active',
  });

  await GmailToken.create({
    userId,
    email: `${suffix}@example.test`,
    accessToken: `enc-access-${suffix}`,
    refreshToken: `enc-refresh-${suffix}`,
    expiresAt: new Date(Date.now() + 3600_000),
  });

  await SubscriptionCandidate.create([
    {
      userId,
      messageId: `msg-${suffix}-1`,
      vendorName: `Notion-${suffix}`,
      confidenceScore: 88,
      status: 'PENDING',
    },
    {
      userId,
      messageId: `msg-${suffix}-2`,
      vendorName: `Linear-${suffix}`,
      confidenceScore: 92,
      status: 'APPROVED',
      subscriptionId: sub1._id,
    },
  ]);

  await IgnoredEmail.create([
    { userId, messageId: `ignored-${suffix}-1` },
    { userId, messageId: `ignored-${suffix}-2` },
  ]);

  await OAuthState.create({
    state: `state-${suffix}-${Date.now()}-${Math.random()}`,
    userId,
  });

  await AlertRule.create({
    userId,
    daysBefore: 7,
    channels: ['email', 'in-app'],
    enabled: true,
  });

  await NotificationLog.create([
    {
      userId,
      subscriptionId: sub1._id,
      renewalDate,
      channel: 'email',
      status: 'SENT',
      message: `Renewal notice ${suffix} 1`,
    },
    {
      userId,
      subscriptionId: sub2._id,
      renewalDate,
      channel: 'in-app',
      status: 'PENDING',
      message: `Renewal notice ${suffix} 2`,
    },
  ]);
}

async function getUserCounts(userId) {
  const [
    subscriptions,
    gmailTokens,
    subscriptionCandidates,
    ignoredEmails,
    oauthStates,
    alertRules,
    notificationLogs,
  ] = await Promise.all(ALL_MODELS.map((Model) => Model.countDocuments({ userId })));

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
  const other = await generateKeyPair('RS256');

  vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(publicKey));
  vi.stubEnv('CLERK_SECRET_KEY', undefined);
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  vi.stubEnv('CLERK_CLOCK_SKEW_MS', '5000');
  vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'ab'.repeat(32));
  vi.stubEnv('TOKEN_ENCRYPTION_KEY_PREVIOUS', undefined);

  await startDb();

  const now = Math.floor(Date.now() / 1000);
  const sign = (user, key, expiry) =>
    new SignJWT({ azp: 'http://localhost:3000' })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
      .setIssuer('https://clerk.example.com')
      .setSubject(user)
      .setIssuedAt(now - 120)
      .setExpirationTime(expiry)
      .sign(key);

  tokens[ALICE] = await sign(ALICE, privateKey, now + 600);
  tokens[BOB] = await sign(BOB, privateKey, now + 600);
  tokens[CHARLIE] = await sign(CHARLIE, privateKey, now + 600);
  tokens.invalid = await sign(ALICE, other.privateKey, now + 600);
  tokens.expired = await sign(ALICE, privateKey, now - 60);
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await stopDb();
});

beforeEach(async () => {
  await Promise.all(ALL_MODELS.map((Model) => Model.deleteMany({})));
});

describe('DELETE /api/account/data', () => {
  it.each([
    ['missing', 'UNAUTHORIZED'],
    ['malformed', 'INVALID_AUTH_HEADER'],
    ['invalid', 'INVALID_TOKEN'],
    ['expired', 'TOKEN_EXPIRED'],
  ])('rejects %s credentials with 401 and leaves data untouched', async (kind, code) => {
    await seedUserData(ALICE, 'alice');

    const req = request(app)
      .delete(ENDPOINT)
      .set('x-user-id', ALICE)
      .send({ confirm: 'DELETE' });

    if (kind === 'malformed') req.set('Authorization', 'Basic invalid-header');
    if (tokens[kind]) req.set('Authorization', `Bearer ${tokens[kind]}`);

    const { body } = await req.expect(401);
    expect(body.error.code).toBe(code);

    expect(await getUserCounts(ALICE)).toEqual({
      subscriptions: 2,
      gmailTokens: 1,
      subscriptionCandidates: 2,
      ignoredEmails: 2,
      oauthStates: 1,
      alertRules: 1,
      notificationLogs: 2,
    });
  });

  it.each([
    ['empty body', {}],
    ['lowercase confirm', { confirm: 'delete' }],
    ['confirm with trailing space', { confirm: 'DELETE ' }],
    ['wrong phrase', { confirm: 'PURGE' }],
    ['non-string confirm', { confirm: true }],
    ['null confirm', { confirm: null }],
  ])('returns 400 for %s without deleting any records', async (_label, payload) => {
    await seedUserData(ALICE, 'alice');

    const { body } = await request(app)
      .delete(ENDPOINT)
      .set('Authorization', `Bearer ${tokens[ALICE]}`)
      .send(payload)
      .expect(400);

    expect(body.success).toBe(false);
    expect(body.error.code).toBe('CONFIRMATION_REQUIRED');

    expect(await getUserCounts(ALICE)).toEqual({
      subscriptions: 2,
      gmailTokens: 1,
      subscriptionCandidates: 2,
      ignoredEmails: 2,
      oauthStates: 1,
      alertRules: 1,
      notificationLogs: 2,
    });
  });

  it('purges all user-scoped collections for the signed-in user while leaving other users untouched', async () => {
    await seedUserData(ALICE, 'alice');
    await seedUserData(BOB, 'bob');

    const res = await request(app)
      .delete(`${ENDPOINT}?userId=${BOB}`)
      .set('Authorization', `Bearer ${tokens[ALICE]}`)
      .send({ confirm: 'DELETE', userId: BOB })
      .expect(200);

    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      success: true,
      message: 'All account data permanently deleted.',
      deleted: {
        subscriptions: 2,
        gmailTokens: 1,
        subscriptionCandidates: 2,
        ignoredEmails: 2,
        oauthStates: 1,
        alertRules: 1,
        notificationLogs: 2,
      },
      totalDeleted: 11,
    });

    expect(await getUserCounts(ALICE)).toEqual({
      subscriptions: 0,
      gmailTokens: 0,
      subscriptionCandidates: 0,
      ignoredEmails: 0,
      oauthStates: 0,
      alertRules: 0,
      notificationLogs: 0,
    });

    expect(await getUserCounts(BOB)).toEqual({
      subscriptions: 2,
      gmailTokens: 1,
      subscriptionCandidates: 2,
      ignoredEmails: 2,
      oauthStates: 1,
      alertRules: 1,
      notificationLogs: 2,
    });
  });

  it('succeeds idempotently with zero deletion counts when called again or on an empty account', async () => {
    await seedUserData(ALICE, 'alice');
    await seedUserData(BOB, 'bob');

    await request(app)
      .delete(ENDPOINT)
      .set('Authorization', `Bearer ${tokens[ALICE]}`)
      .send({ confirm: 'DELETE' })
      .expect(200);

    const repeatRes = await request(app)
      .delete(ENDPOINT)
      .set('Authorization', `Bearer ${tokens[ALICE]}`)
      .send({ confirm: 'DELETE' })
      .expect(200);

    expect(repeatRes.body).toEqual({
      success: true,
      message: 'All account data permanently deleted.',
      deleted: {
        subscriptions: 0,
        gmailTokens: 0,
        subscriptionCandidates: 0,
        ignoredEmails: 0,
        oauthStates: 0,
        alertRules: 0,
        notificationLogs: 0,
      },
      totalDeleted: 0,
    });

    const emptyRes = await request(app)
      .delete(ENDPOINT)
      .set('Authorization', `Bearer ${tokens[CHARLIE]}`)
      .send({ confirm: 'DELETE' })
      .expect(200);

    expect(emptyRes.body.totalDeleted).toBe(0);
    expect(await getUserCounts(BOB)).toEqual({
      subscriptions: 2,
      gmailTokens: 1,
      subscriptionCandidates: 2,
      ignoredEmails: 2,
      oauthStates: 1,
      alertRules: 1,
      notificationLogs: 2,
    });
  });

  it('also purges UserPreference records when a UserPreference model is registered', async () => {
    const existingModel = mongoose.models.UserPreference;
    const TempPreference =
      existingModel ||
      mongoose.model(
        'UserPreference',
        new mongoose.Schema({ userId: String, displayCurrency: String })
      );

    try {
      await TempPreference.deleteMany({});
      await TempPreference.create([
        { userId: ALICE, displayCurrency: 'EUR' },
        { userId: BOB, displayCurrency: 'INR' },
      ]);

      const res = await request(app)
        .delete(ENDPOINT)
        .set('Authorization', `Bearer ${tokens[ALICE]}`)
        .send({ confirm: 'DELETE' })
        .expect(200);

      expect(res.body.deleted.preferences).toBe(1);
      expect(await TempPreference.countDocuments({ userId: ALICE })).toBe(0);
      expect(await TempPreference.countDocuments({ userId: BOB })).toBe(1);
    } finally {
      await TempPreference.deleteMany({});
      if (!existingModel && typeof mongoose.deleteModel === 'function') {
        mongoose.deleteModel('UserPreference');
      }
    }
  });
});
