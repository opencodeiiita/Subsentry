import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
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

const USER_A = 'user_alice_purge';
const USER_B = 'user_bob_keep';
const tokens = {};

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const wrongKey = await generateKeyPair('RS256');
  vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(publicKey));
  vi.stubEnv('CLERK_SECRET_KEY', undefined);
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  vi.stubEnv('CLERK_CLOCK_SKEW_MS', '5000');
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

  tokens[USER_A] = await sign(USER_A, privateKey, now + 600);
  tokens[USER_B] = await sign(USER_B, privateKey, now + 600);
  tokens.invalid = await sign(USER_A, wrongKey.privateKey, now + 600);
  tokens.expired = await sign(USER_A, privateKey, now - 60);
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

async function seedUser(userId, suffix) {
  const renewalDate = new Date('2030-06-01T00:00:00.000Z');
  const sub1 = await Subscription.create({
    userId,
    name: `Stream ${suffix}`,
    amount: 15,
    billingCycle: 'monthly',
    renewalDate,
  });
  const sub2 = await Subscription.create({
    userId,
    name: `Cloud ${suffix}`,
    amount: 99,
    billingCycle: 'yearly',
    renewalDate,
  });

  await GmailToken.create({
    userId,
    email: `${suffix}@example.test`,
    accessToken: `enc-access-${suffix}`,
    refreshToken: `enc-refresh-${suffix}`,
    expiresAt: new Date(Date.now() + 3_600_000),
  });

  await SubscriptionCandidate.create([
    {
      userId,
      messageId: `msg-cand-1-${suffix}`,
      vendorName: `Vendor ${suffix}`,
      confidenceScore: 88,
    },
    {
      userId,
      messageId: `msg-cand-2-${suffix}`,
      vendorName: `Vendor2 ${suffix}`,
      confidenceScore: 72,
    },
  ]);

  await IgnoredEmail.create({
    userId,
    messageId: `msg-ignored-${suffix}`,
  });

  await OAuthState.create({
    state: `state-${suffix}-${Date.now()}`,
    userId,
  });

  await AlertRule.create({
    userId,
    daysBefore: 7,
    channels: ['email', 'in-app'],
    enabled: true,
  });

  await NotificationLog.create({
    userId,
    subscriptionId: sub1._id,
    renewalDate,
    channel: 'in-app',
    status: 'SENT',
    message: `Upcoming renewal for ${sub1.name}`,
  });

  return { sub1, sub2 };
}

describe('DELETE /api/account/data', () => {
  it.each([
    ['missing', 'UNAUTHORIZED'],
    ['malformed', 'INVALID_AUTH_HEADER'],
    ['invalid', 'INVALID_TOKEN'],
    ['expired', 'TOKEN_EXPIRED'],
  ])('rejects %s credentials with 401', async (kind, code) => {
    const req = request(app).delete('/api/account/data').send({ confirm: 'DELETE' });
    if (kind === 'malformed') req.set('Authorization', 'Basic invalid');
    if (tokens[kind]) req.set('Authorization', `Bearer ${tokens[kind]}`);

    const { body } = await req.expect(401);
    expect(body.error.code).toBe(code);
  });

  it.each([
    ['missing body', undefined],
    ['empty object', {}],
    ['lowercase confirm', { confirm: 'delete' }],
    ['wrong string', { confirm: 'YES' }],
    ['boolean true', { confirm: true }],
    ['null value', { confirm: null }],
  ])('returns 400 and preserves data for %s', async (_, payload) => {
    await seedUser(USER_A, 'a');

    const req = request(app)
      .delete('/api/account/data')
      .set('Authorization', `Bearer ${tokens[USER_A]}`);

    if (payload !== undefined) {
      req.send(payload);
    }

    const { body } = await req.expect(400);
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('CONFIRMATION_REQUIRED');

    expect(await Subscription.countDocuments({ userId: USER_A })).toBe(2);
    expect(await GmailToken.countDocuments({ userId: USER_A })).toBe(1);
    expect(await SubscriptionCandidate.countDocuments({ userId: USER_A })).toBe(2);
    expect(await IgnoredEmail.countDocuments({ userId: USER_A })).toBe(1);
    expect(await OAuthState.countDocuments({ userId: USER_A })).toBe(1);
    expect(await AlertRule.countDocuments({ userId: USER_A })).toBe(1);
    expect(await NotificationLog.countDocuments({ userId: USER_A })).toBe(1);
  });

  it('purges all collections for the authenticated user and leaves another user untouched', async () => {
    await seedUser(USER_A, 'a');
    await seedUser(USER_B, 'b');

    const { body } = await request(app)
      .delete('/api/account/data')
      .set('Authorization', `Bearer ${tokens[USER_A]}`)
      .send({ confirm: 'DELETE', userId: USER_B })
      .expect(200);

    expect(body.success).toBe(true);
    expect(body.deleted).toEqual({
      subscriptions: 2,
      gmailTokens: 1,
      subscriptionCandidates: 2,
      ignoredEmails: 1,
      oauthStates: 1,
      alertRules: 1,
      notificationLogs: 1,
    });
    expect(body.totalDeleted).toBe(9);

    // User A is completely purged.
    expect(await Subscription.countDocuments({ userId: USER_A })).toBe(0);
    expect(await GmailToken.countDocuments({ userId: USER_A })).toBe(0);
    expect(await SubscriptionCandidate.countDocuments({ userId: USER_A })).toBe(0);
    expect(await IgnoredEmail.countDocuments({ userId: USER_A })).toBe(0);
    expect(await OAuthState.countDocuments({ userId: USER_A })).toBe(0);
    expect(await AlertRule.countDocuments({ userId: USER_A })).toBe(0);
    expect(await NotificationLog.countDocuments({ userId: USER_A })).toBe(0);

    // User B is completely untouched.
    expect(await Subscription.countDocuments({ userId: USER_B })).toBe(2);
    expect(await GmailToken.countDocuments({ userId: USER_B })).toBe(1);
    expect(await SubscriptionCandidate.countDocuments({ userId: USER_B })).toBe(2);
    expect(await IgnoredEmail.countDocuments({ userId: USER_B })).toBe(1);
    expect(await OAuthState.countDocuments({ userId: USER_B })).toBe(1);
    expect(await AlertRule.countDocuments({ userId: USER_B })).toBe(1);
    expect(await NotificationLog.countDocuments({ userId: USER_B })).toBe(1);
  });

  it('succeeds idempotently with zero counts when called again on an empty account', async () => {
    await seedUser(USER_A, 'a');

    await request(app)
      .delete('/api/account/data')
      .set('Authorization', `Bearer ${tokens[USER_A]}`)
      .send({ confirm: 'DELETE' })
      .expect(200);

    const { body } = await request(app)
      .delete('/api/account/data')
      .set('Authorization', `Bearer ${tokens[USER_A]}`)
      .send({ confirm: 'DELETE' })
      .expect(200);

    expect(body.success).toBe(true);
    expect(body.deleted).toEqual({
      subscriptions: 0,
      gmailTokens: 0,
      subscriptionCandidates: 0,
      ignoredEmails: 0,
      oauthStates: 0,
      alertRules: 0,
      notificationLogs: 0,
    });
    expect(body.totalDeleted).toBe(0);
  });
});
