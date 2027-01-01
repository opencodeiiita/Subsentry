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

const A = 'user_purge_alice';
const B = 'user_purge_bob';
const path = '/api/account/data';
let token;
let wrongToken;
let expiredToken;
let snapshots;

const models = {
  subscriptions: Subscription,
  gmailTokens: GmailToken,
  subscriptionCandidates: SubscriptionCandidate,
  ignoredEmails: IgnoredEmail,
  oauthStates: OAuthState,
  alertRules: AlertRule,
  notificationLogs: NotificationLog,
};
const collections = () => ({
  ...Object.fromEntries(Object.entries(models).map(([key, model]) => [key, model.collection])),
  userPreferences: mongoose.connection.collection('userpreferences'),
});

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const wrong = await generateKeyPair('RS256');
  vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(publicKey));
  vi.stubEnv('CLERK_SECRET_KEY', undefined);
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  vi.stubEnv('CLERK_ISSUER', 'https://clerk.example.com');
  vi.stubEnv('CLERK_CLOCK_SKEW_MS', '5000');
  const now = Math.floor(Date.now() / 1000);
  const sign = (key, expiry) => new SignJWT({ azp: 'http://localhost:3000' })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
    .setSubject(A)
    .setIssuer('https://clerk.example.com')
    .setIssuedAt(now - 120)
    .setExpirationTime(expiry)
    .sign(key);
  token = await sign(privateKey, now + 3600);
  wrongToken = await sign(wrong.privateKey, now + 3600);
  expiredToken = await sign(privateKey, now - 60);
  await startDb();
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await stopDb();
});

async function seedAccount(userId) {
  const plan = await Subscription.create({
    userId, name: 'Synthetic plan', amount: 12, billingCycle: 'monthly', renewalDate: '2030-03-01',
  });
  await Subscription.create({
    userId, name: 'Synthetic second plan', amount: 7, billingCycle: 'weekly', renewalDate: '2030-04-01',
  });
  await GmailToken.create({
    userId, email: 'synthetic@example.test', accessToken: 'fixture-only', refreshToken: 'fixture-only',
    expiresAt: new Date('2030-01-01'),
  });
  await SubscriptionCandidate.create({
    userId, messageId: 'shared-message', vendorName: 'Synthetic vendor', confidenceScore: 80,
  });
  await IgnoredEmail.create({ userId, messageId: 'shared-ignored' });
  await OAuthState.create({ userId, state: `fake-state-${userId}` });
  await AlertRule.create({ userId, daysBefore: 7 });
  await NotificationLog.create({
    userId, subscriptionId: plan._id, renewalDate: '2030-03-01', channel: 'in-app',
  });
  await mongoose.connection.collection('userpreferences').insertOne({ userId, displayCurrency: 'EUR' });
}

async function snapshot(userId) {
  return Object.fromEntries(await Promise.all(
    Object.entries(collections()).map(async ([key, collection]) =>
      [key, await collection.find({ userId }).sort({ _id: 1 }).toArray()]),
  ));
}

describe('DELETE /api/account/data (isolated in-memory MongoDB)', () => {
  beforeEach(async () => {
    // Only synthetic fixtures in this test database; never connect to MONGO_URI.
    await Promise.all(Object.values(collections()).map(collection => collection.deleteMany({ userId: { $in: [A, B] } })));
    await seedAccount(A);
    await seedAccount(B);
    snapshots = { A: await snapshot(A), B: await snapshot(B) };
  });

  function ownRequest() {
    return request(app).delete(path).set('Authorization', 'Bearer ' + token);
  }

  async function expectBothUnchanged() {
    expect(await snapshot(A)).toEqual(snapshots.A);
    expect(await snapshot(B)).toEqual(snapshots.B);
  }

  const expectedCounts = {
    subscriptions: 2,
    gmailTokens: 1,
    subscriptionCandidates: 1,
    ignoredEmails: 1,
    oauthStates: 1,
    alertRules: 1,
    notificationLogs: 1,
    userPreferences: 1,
  };

  it('rejects missing, forged and expired bearer tokens before modifying data', async () => {
    await request(app).delete(path).send({ confirm: 'DELETE' }).expect(401);
    await request(app).delete(path).set('Authorization', 'Bearer ' + wrongToken).send({ confirm: 'DELETE' }).expect(401);
    await request(app).delete(path).set('Authorization', 'Bearer ' + expiredToken).send({ confirm: 'DELETE' }).expect(401);
    await expectBothUnchanged();
  });

  it.each([{}, { confirm: 'delete' }, { confirm: ' DELETE ' }, { confirm: true }, { confirm: ['DELETE'] }, { confirm: { $eq: 'DELETE' } }])(
    'requires the exact confirmation string: %j',
    async (body) => {
      const result = await ownRequest().send(body).expect(400);
      expect(result.body.error.code).toBe('CONFIRMATION_REQUIRED');
      await expectBothUnchanged();
    },
  );

  it('purges every owned collection, ignores spoofed user selectors, and preserves the other account byte-for-byte', async () => {
    const result = await ownRequest().query({ userId: B })
      .set('x-user-id', B)
      .send({ confirm: 'DELETE', userId: B, filter: {} })
      .expect(200);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.body).toEqual({ success: true, deletedCounts: expectedCounts });
    expect(await snapshot(A)).toEqual(Object.fromEntries(Object.keys(collections()).map(key => [key, []])));
    expect(await snapshot(B)).toEqual(snapshots.B);
  });

  it('returns zero counts for a repeated purge', async () => {
    await ownRequest().send({ confirm: 'DELETE' }).expect(200);
    const result = await ownRequest().send({ confirm: 'DELETE' }).expect(200);
    expect(result.body).toEqual({
      success: true,
      deletedCounts: Object.fromEntries(Object.keys(expectedCounts).map(key => [key, 0])),
    });
    expect(await snapshot(B)).toEqual(snapshots.B);
  });

  it('does not report success for a partial database failure and can safely retry', async () => {
    const failure = vi.spyOn(IgnoredEmail, 'deleteMany').mockRejectedValueOnce(new Error('fixture failure'));
    const result = await ownRequest().send({ confirm: 'DELETE' }).expect(500);
    expect(result.body.error.code).toBe('PURGE_INCOMPLETE');
    expect(result.body.success).toBe(false);
    expect(JSON.stringify(result.body)).not.toContain('fixture failure');
    expect(await snapshot(B)).toEqual(snapshots.B);
    failure.mockRestore();
    const retried = await ownRequest().send({ confirm: 'DELETE' }).expect(200);
    expect(retried.body.deletedCounts.ignoredEmails).toBe(1);
    expect(await snapshot(A)).toEqual(Object.fromEntries(Object.keys(collections()).map(key => [key, []])));
    expect(await snapshot(B)).toEqual(snapshots.B);
  });
});
