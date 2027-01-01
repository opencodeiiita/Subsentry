import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../src/app.js';
import { Subscription } from '../src/models/Subscription.js';
import { GmailToken } from '../src/models/GmailToken.js';
import { SubscriptionCandidate } from '../src/models/SubscriptionCandidate.js';
import { IgnoredEmail } from '../src/models/IgnoredEmail.js';
import { OAuthState } from '../src/models/OAuthState.js';
import { AlertRule } from '../src/models/AlertRule.js';
import { NotificationLog } from '../src/models/NotificationLog.js';
import { startDb, stopDb } from './helpers/testDb.js';

const A = 'user_alice';
const B = 'user_bob';
const tokens = {};
const PATH = '/api/account/data';

const MODELS = {
  notificationLogs: NotificationLog,
  alertRules: AlertRule,
  ignoredEmails: IgnoredEmail,
  subscriptionCandidates: SubscriptionCandidate,
  oauthStates: OAuthState,
  gmailTokens: GmailToken,
  subscriptions: Subscription,
};

/** One document of every owned type, written for the given user. */
async function seedAccount(userId) {
  const subscription = await Subscription.create({
    userId,
    name: 'Music',
    amount: 12,
    billingCycle: 'monthly',
    renewalDate: new Date('2030-03-01T00:00:00.000Z'),
  });
  await GmailToken.create({
    userId,
    email: `${userId}@example.test`,
    accessToken: 'access-token',
    refreshToken: 'refresh-token',
    expiresAt: new Date('2030-03-01T00:00:00.000Z'),
  });
  await SubscriptionCandidate.create({
    userId,
    messageId: `msg-${userId}`,
    vendorName: 'Music',
    confidenceScore: 0.9,
  });
  await IgnoredEmail.create({ userId, messageId: `ignored-${userId}` });
  await OAuthState.create({
    state: `state-${userId}`,
    userId,
    expiresAt: new Date('2030-03-01T00:00:00.000Z'),
  });
  await AlertRule.create({ userId, daysBefore: 3, channels: ['in-app'], enabled: true });
  await NotificationLog.create({
    userId,
    subscriptionId: subscription._id,
    renewalDate: new Date('2030-03-01T00:00:00.000Z'),
    channel: 'in-app',
  });
}

async function countFor(userId) {
  const entries = await Promise.all(
    Object.entries(MODELS).map(async ([key, model]) => [key, await model.countDocuments({ userId })]),
  );
  return Object.fromEntries(entries);
}

function purge(user = A, body = { confirm: 'DELETE' }) {
  return request(app).delete(PATH).set('Authorization', 'Bearer ' + tokens[user]).send(body);
}

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(publicKey));
  vi.stubEnv('CLERK_SECRET_KEY', undefined);
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  vi.stubEnv('CLERK_CLOCK_SKEW_MS', '5000');
  vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'ab'.repeat(32));
  vi.stubEnv('TOKEN_ENCRYPTION_KEY_PREVIOUS', undefined);
  await startDb();

  const now = Math.floor(Date.now() / 1000);
  const sign = (user) => new SignJWT({ azp: 'http://localhost:3000' })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
    .setIssuer('https://clerk.example.com')
    .setSubject(user)
    .setIssuedAt(now - 120)
    .setExpirationTime(now + 600)
    .sign(privateKey);

  tokens[A] = await sign(A);
  tokens[B] = await sign(B);
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await stopDb();
});

beforeEach(async () => {
  await Promise.all(Object.values(MODELS).map((model) => model.deleteMany({})));
});

describe('DELETE /api/account/data', () => {
  it('requires authentication', async () => {
    const { body } = await request(app).delete(PATH).send({ confirm: 'DELETE' }).expect(401);
    expect(body.error.code).toBe('UNAUTHORIZED');
  });

  it('rejects a missing confirmation without deleting anything', async () => {
    await seedAccount(A);
    const { body } = await purge(A, {}).expect(400);
    expect(body.error.code).toBe('CONFIRMATION_REQUIRED');
    expect(await countFor(A)).toEqual({
      notificationLogs: 1, alertRules: 1, ignoredEmails: 1, subscriptionCandidates: 1,
      oauthStates: 1, gmailTokens: 1, subscriptions: 1,
    });
  });

  it('rejects a wrong confirmation string', async () => {
    await seedAccount(A);
    await purge(A, { confirm: 'delete' }).expect(400);
    expect((await countFor(A)).subscriptions).toBe(1);
  });

  it('deletes every collection the account owns and reports the counts', async () => {
    await seedAccount(A);
    const { body } = await purge(A).expect(200);

    expect(body.deleted).toEqual({
      notificationLogs: 1, alertRules: 1, ignoredEmails: 1, subscriptionCandidates: 1,
      oauthStates: 1, gmailTokens: 1, subscriptions: 1,
    });
    expect(body.totalDeleted).toBe(7);
    expect(await countFor(A)).toEqual({
      notificationLogs: 0, alertRules: 0, ignoredEmails: 0, subscriptionCandidates: 0,
      oauthStates: 0, gmailTokens: 0, subscriptions: 0,
    });
  });

  it('never touches another account', async () => {
    await seedAccount(A);
    await seedAccount(B);

    await purge(A).expect(200);

    expect(await countFor(A)).toEqual({
      notificationLogs: 0, alertRules: 0, ignoredEmails: 0, subscriptionCandidates: 0,
      oauthStates: 0, gmailTokens: 0, subscriptions: 0,
    });
    expect(await countFor(B)).toEqual({
      notificationLogs: 1, alertRules: 1, ignoredEmails: 1, subscriptionCandidates: 1,
      oauthStates: 1, gmailTokens: 1, subscriptions: 1,
    });
  });

  it('is idempotent on an already empty account', async () => {
    const first = await purge(A).expect(200);
    expect(first.body.totalDeleted).toBe(0);

    await seedAccount(A);
    await purge(A).expect(200);
    const second = await purge(A).expect(200);
    expect(second.body.totalDeleted).toBe(0);
    expect(second.body.message).toMatch(/nothing|no account data/i);
  });
});
