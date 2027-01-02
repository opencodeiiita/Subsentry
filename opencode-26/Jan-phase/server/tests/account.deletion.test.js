import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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

let jwtKey;
let privateKey;

const signToken = (userId, expiresIn = '10m') =>
  new SignJWT({ azp: 'http://localhost:3000' })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
    .setIssuer('https://clerk.example.com')
    .setSubject(userId)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(privateKey);

async function seedUser(userId) {
  const renewalDate = new Date('2027-02-01T00:00:00.000Z');
  const [subA, subB] = await Subscription.create([
    {
      userId,
      name: `${userId} Netflix`,
      amount: 15.99,
      currency: 'USD',
      billingCycle: 'monthly',
      renewalDate,
    },
    {
      userId,
      name: `${userId} Spotify`,
      amount: 9.99,
      currency: 'USD',
      billingCycle: 'monthly',
      renewalDate,
    },
  ]);

  await GmailToken.create({
    userId,
    email: `${userId}@example.com`,
    accessToken: `enc-access-${userId}`,
    refreshToken: `enc-refresh-${userId}`,
    expiresAt: new Date(Date.now() + 3600_000),
  });

  await SubscriptionCandidate.create([
    {
      userId,
      messageId: `${userId}-msg-1`,
      vendorName: 'Netflix',
      confidenceScore: 95,
    },
    {
      userId,
      messageId: `${userId}-msg-2`,
      vendorName: 'Spotify',
      confidenceScore: 90,
    },
  ]);

  await IgnoredEmail.create({
    userId,
    messageId: `${userId}-ignored-1`,
  });

  await OAuthState.create({
    state: `state-${userId}-1`,
    userId,
    expiresAt: new Date(Date.now() + 600_000),
  });

  await AlertRule.create({
    userId,
    daysBefore: 5,
    channels: ['email', 'in-app'],
    enabled: true,
  });

  await NotificationLog.create({
    userId,
    subscriptionId: subA._id,
    renewalDate,
    channel: 'in-app',
    status: 'SENT',
    message: `${userId} renewal reminder`,
    sentAt: new Date(),
  });

  return { subA, subB };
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
  await startDb();
  await Promise.all([
    Subscription.init(),
    GmailToken.init(),
    SubscriptionCandidate.init(),
    IgnoredEmail.init(),
    OAuthState.init(),
    AlertRule.init(),
    NotificationLog.init(),
  ]);
  const keyPair = await generateKeyPair('RS256');
  privateKey = keyPair.privateKey;
  jwtKey = await exportSPKI(keyPair.publicKey);
}, 120_000);

beforeEach(async () => {
  vi.stubEnv('CLERK_JWT_KEY', jwtKey);
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  vi.stubEnv('CLERK_ISSUER', 'https://clerk.example.com');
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

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(stopDb);

describe('DELETE /api/account/data', () => {
  it('requires authentication', async () => {
    await seedUser('alice');

    await request(app)
      .delete('/api/account/data')
      .send({ confirm: 'DELETE' })
      .expect(401);

    await request(app)
      .delete('/api/account/data')
      .auth('invalid.token', { type: 'bearer' })
      .send({ confirm: 'DELETE' })
      .expect(401);

    const expired = await signToken('alice', '-60s');
    await request(app)
      .delete('/api/account/data')
      .auth(expired, { type: 'bearer' })
      .send({ confirm: 'DELETE' })
      .expect(401);

    expect(await countUserRecords('alice')).toEqual({
      subscriptions: 2,
      gmailTokens: 1,
      subscriptionCandidates: 2,
      ignoredEmails: 1,
      oauthStates: 1,
      alertRules: 1,
      notificationLogs: 1,
    });
  });

  it.each([
    [undefined],
    [{}],
    [{ confirm: '' }],
    [{ confirm: 'delete' }],
    [{ confirm: ' DELETE ' }],
    [{ confirm: true }],
    [{ confirm: ['DELETE'] }],
    [[]],
  ])('rejects missing or invalid confirmation payload %j with 400 without deleting records', async (payload) => {
    await seedUser('alice');
    const aliceToken = await signToken('alice');

    const req = request(app)
      .delete('/api/account/data')
      .auth(aliceToken, { type: 'bearer' });

    if (payload !== undefined) {
      req.send(payload);
    }

    await req.expect(400);

    expect(await countUserRecords('alice')).toEqual({
      subscriptions: 2,
      gmailTokens: 1,
      subscriptionCandidates: 2,
      ignoredEmails: 1,
      oauthStates: 1,
      alertRules: 1,
      notificationLogs: 1,
    });
  });

  it('purges all 7 user-scoped collections while leaving another user untouched', async () => {
    await seedUser('alice');
    await seedUser('bob');

    const aliceToken = await signToken('alice');

    // Also include a spoofed userId to verify strict token scoping.
    const res = await request(app)
      .delete('/api/account/data')
      .auth(aliceToken, { type: 'bearer' })
      .send({ confirm: 'DELETE', userId: 'bob' })
      .expect(200);

    expect(res.body).toEqual({
      message: 'Account data permanently deleted',
      deleted: {
        subscriptions: 2,
        gmailTokens: 1,
        subscriptionCandidates: 2,
        ignoredEmails: 1,
        oauthStates: 1,
        alertRules: 1,
        notificationLogs: 1,
        userPreferences: 0,
      },
      totalDeleted: 9,
    });

    expect(await countUserRecords('alice')).toEqual({
      subscriptions: 0,
      gmailTokens: 0,
      subscriptionCandidates: 0,
      ignoredEmails: 0,
      oauthStates: 0,
      alertRules: 0,
      notificationLogs: 0,
    });

    expect(await countUserRecords('bob')).toEqual({
      subscriptions: 2,
      gmailTokens: 1,
      subscriptionCandidates: 2,
      ignoredEmails: 1,
      oauthStates: 1,
      alertRules: 1,
      notificationLogs: 1,
    });
  });

  it('succeeds idempotently with zero counts when called again on an empty account', async () => {
    const aliceToken = await signToken('alice');

    const res = await request(app)
      .delete('/api/account/data')
      .auth(aliceToken, { type: 'bearer' })
      .send({ confirm: 'DELETE' })
      .expect(200);

    expect(res.body).toEqual({
      message: 'Account data permanently deleted',
      deleted: {
        subscriptions: 0,
        gmailTokens: 0,
        subscriptionCandidates: 0,
        ignoredEmails: 0,
        oauthStates: 0,
        alertRules: 0,
        notificationLogs: 0,
        userPreferences: 0,
      },
      totalDeleted: 0,
    });
  });
});
