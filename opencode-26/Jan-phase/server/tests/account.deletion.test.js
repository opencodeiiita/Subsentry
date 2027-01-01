import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import app from '../src/app.js';
import { encryptToken } from '../src/config/gmail.config.js';
import { AlertRule } from '../src/models/AlertRule.js';
import { GmailToken } from '../src/models/GmailToken.js';
import { IgnoredEmail } from '../src/models/IgnoredEmail.js';
import { NotificationLog } from '../src/models/NotificationLog.js';
import { OAuthState } from '../src/models/OAuthState.js';
import { Subscription } from '../src/models/Subscription.js';
import { SubscriptionCandidate } from '../src/models/SubscriptionCandidate.js';
import { startDb, stopDb } from './helpers/testDb.js';

const revokeToken = vi.hoisted(() => vi.fn());
vi.mock('../src/config/gmail.config.js', async (importOriginal) => ({
  ...(await importOriginal()),
  createOAuth2Client: () => ({ revokeToken }),
}));

const A = 'user_alice';
const B = 'user_bob';
const tokens = {};
const MODELS = {
  oauthStates: OAuthState,
  gmailTokens: GmailToken,
  candidates: SubscriptionCandidate,
  ignoredEmails: IgnoredEmail,
  alertRules: AlertRule,
  subscriptions: Subscription,
  notificationLogs: NotificationLog,
};
const ONE_EACH = Object.fromEntries(Object.keys(MODELS).map((name) => [name, 1]));
const NONE = Object.fromEntries(Object.keys(MODELS).map((name) => [name, 0]));

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(publicKey));
  vi.stubEnv('CLERK_SECRET_KEY', undefined);
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'ab'.repeat(32));
  await startDb();

  const now = Math.floor(Date.now() / 1000);
  for (const user of [A, B]) {
    tokens[user] = await new SignJWT({ azp: 'http://localhost:3000' })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
      .setIssuer('https://clerk.example.com')
      .setSubject(user)
      .setIssuedAt(now - 10)
      .setExpirationTime(now + 600)
      .sign(privateKey);
  }
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await stopDb();
});

// Raw inserts: these tests are about whose documents get removed, not about schema rules.
const seed = (userId) =>
  Promise.all(
    Object.entries(MODELS).map(([name, Model]) =>
      Model.collection.insertOne({
        userId,
        state: `${userId}-state`,
        messageId: `${userId}-message`,
        dedupeHash: `${userId}-hash`,
        subscriptionId: `${userId}-subscription`,
        name,
        ...(Model === GmailToken && { refreshToken: encryptToken(`refresh-${userId}`) }),
      }),
    ),
  );

const countsFor = async (userId) =>
  Object.fromEntries(
    await Promise.all(
      Object.entries(MODELS).map(async ([name, Model]) => [name, await Model.countDocuments({ userId })]),
    ),
  );

const purge = (user, body = { confirm: 'DELETE' }) =>
  request(app).delete('/api/account/data').set('Authorization', `Bearer ${tokens[user]}`).send(body);

beforeEach(async () => {
  await Promise.all(Object.values(MODELS).map((Model) => Model.deleteMany({})));
  await Promise.all([seed(A), seed(B)]);
  revokeToken.mockReset().mockResolvedValue({});
});

describe('DELETE /api/account/data', () => {
  it('deletes every collection for the caller and nothing of anyone else', async () => {
    const response = await purge(A);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, deleted: ONE_EACH, gmailAccessRevoked: true });
    expect(await countsFor(A)).toEqual(NONE);
    expect(await countsFor(B)).toEqual(ONE_EACH);
    expect(revokeToken).toHaveBeenCalledExactlyOnceWith(`refresh-${A}`);
  });

  it('succeeds again on an empty account', async () => {
    await purge(A);
    revokeToken.mockClear();
    const response = await purge(A);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, deleted: NONE, gmailAccessRevoked: null });
    expect(revokeToken).not.toHaveBeenCalled();
  });

  it('still deletes the data when Google cannot revoke access', async () => {
    revokeToken.mockRejectedValue(new Error('invalid_token'));
    const response = await purge(A);

    expect(response.status).toBe(200);
    expect(response.body.gmailAccessRevoked).toBe(false);
    expect(await countsFor(A)).toEqual(NONE);
  });

  it.each([
    ['no body', undefined],
    ['an empty object', {}],
    ['the wrong case', { confirm: 'delete' }],
    ['extra spaces', { confirm: ' DELETE ' }],
    ['a boolean', { confirm: true }],
    ['an array', { confirm: ['DELETE'] }],
  ])('returns 400 and keeps everything for %s', async (_label, body) => {
    const response = await purge(A, body ?? null);

    expect(response.status).toBe(400);
    expect(await countsFor(A)).toEqual(ONE_EACH);
    expect(revokeToken).not.toHaveBeenCalled();
  });

  it('ignores a user id sent by the client', async () => {
    await purge(A, { confirm: 'DELETE', userId: B });

    expect(await countsFor(B)).toEqual(ONE_EACH);
  });

  it('rejects a request without a valid token', async () => {
    const response = await request(app).delete('/api/account/data').send({ confirm: 'DELETE' });

    expect(response.status).toBe(401);
    expect(await countsFor(A)).toEqual(ONE_EACH);
  });
});
