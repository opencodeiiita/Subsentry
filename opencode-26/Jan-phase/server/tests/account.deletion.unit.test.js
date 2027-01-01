import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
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

const A = 'user_unit_alice';
const B = 'user_unit_bob';
const route = '/api/account/data';
let token;
let forgery;
const models = {
  subscriptions: Subscription,
  gmailTokens: GmailToken,
  subscriptionCandidates: SubscriptionCandidate,
  ignoredEmails: IgnoredEmail,
  oauthStates: OAuthState,
  alertRules: AlertRule,
  notificationLogs: NotificationLog,
};
const keys = [...Object.keys(models), 'userPreferences'];
let stores;
let deletes;

beforeAll(async () => {
  const good = await generateKeyPair('RS256');
  const bad = await generateKeyPair('RS256');
  vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(good.publicKey));
  vi.stubEnv('CLERK_SECRET_KEY', undefined);
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  vi.stubEnv('CLERK_ISSUER', 'https://clerk.example.com');
  const sign = (key) => new SignJWT({ azp: 'http://localhost:3000' })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
    .setSubject(A)
    .setIssuer('https://clerk.example.com')
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(key);
  token = await sign(good.privateKey);
  forgery = await sign(bad.privateKey);
});

afterAll(() => vi.unstubAllEnvs());

// Deterministic test doubles record the exact selectors, independent of local
// MongoDB availability. The separate account.deletion.test.js verifies real
// MongoDB document counts and isolation in an isolated ephemeral database.
beforeEach(() => {
  stores = Object.fromEntries(keys.map(key => [key, [{ userId: A, id: 1 }, { userId: B, id: 2 }]]));
  deletes = Object.fromEntries(keys.map(key => [key, vi.fn(async (filter) => {
    // Deliberately evaluate the input; an accidentally unscoped filter would
    // delete both accounts, so the assertions below would fail.
    const remaining = stores[key].filter(row =>
      !Object.entries(filter).every(([field, value]) => row[field] === value),
    );
    const deletedCount = stores[key].length - remaining.length;
    stores[key] = remaining;
    return { acknowledged: true, deletedCount };
  })]));
  for (const [key, model] of Object.entries(models)) vi.spyOn(model, 'deleteMany').mockImplementation(deletes[key]);
  vi.spyOn(mongoose.connection, 'collection').mockImplementation((name) => {
    expect(name).toBe('userpreferences');
    return { deleteMany: deletes.userPreferences };
  });
});

const authenticated = () => request(app).delete(route).set('Authorization', 'Bearer ' + token);

describe('account purge HTTP route with collection test doubles', () => {
  it('rejects unauthenticated and forged auth before any delete', async () => {
    await request(app).delete(route).send({ confirm: 'DELETE' }).expect(401);
    await request(app).delete(route).set('Authorization', 'Bearer ' + forgery).send({ confirm: 'DELETE' }).expect(401);
    for (const deleteMany of Object.values(deletes)) expect(deleteMany).not.toHaveBeenCalled();
  });

  it.each([{}, { confirm: 'delete' }, { confirm: ' DELETE ' }, { confirm: ['DELETE'] }, { confirm: { $eq: 'DELETE' } }])(
    'rejects invalid confirmation %j before deleting',
    async (body) => {
      const res = await authenticated().send(body).expect(400);
      expect(res.body.error.code).toBe('CONFIRMATION_REQUIRED');
      for (const deleteMany of Object.values(deletes)) expect(deleteMany).not.toHaveBeenCalled();
    },
  );

  it('passes exactly the verified user ID to all collections and ignores spoofed selectors', async () => {
    const res = await authenticated().query({ userId: B }).send({ confirm: 'DELETE', userId: B }).expect(200);
    expect(res.body).toEqual({ success: true, deletedCounts: Object.fromEntries(keys.map(key => [key, 1])) });
    expect(res.headers['cache-control']).toBe('no-store');
    for (const key of keys) {
      expect(deletes[key]).toHaveBeenCalledExactlyOnceWith({ userId: A });
      expect(stores[key]).toEqual([{ userId: B, id: 2 }]);
    }
  });

  it('returns zero for each collection on a repeat deletion', async () => {
    await authenticated().send({ confirm: 'DELETE' }).expect(200);
    const res = await authenticated().send({ confirm: 'DELETE' }).expect(200);
    expect(res.body.deletedCounts).toEqual(Object.fromEntries(keys.map(key => [key, 0])));
  });

  it('returns retryable failure for incomplete deletion and does not leak details', async () => {
    deletes.ignoredEmails.mockRejectedValueOnce(new Error('secret fixture details'));
    const res = await authenticated().send({ confirm: 'DELETE' }).expect(500);
    expect(res.body.error.code).toBe('PURGE_INCOMPLETE');
    expect(JSON.stringify(res.body)).not.toContain('secret fixture details');
    const retry = await authenticated().send({ confirm: 'DELETE' }).expect(200);
    expect(retry.body.deletedCounts.ignoredEmails).toBe(1);
    for (const key of keys) expect(stores[key]).toEqual([{ userId: B, id: 2 }]);
  });

  it('does not treat an unacknowledged collection delete as successful', async () => {
    deletes.gmailTokens.mockResolvedValueOnce({ acknowledged: false, deletedCount: 0 });
    const res = await authenticated().send({ confirm: 'DELETE' }).expect(500);
    expect(res.body.error.code).toBe('PURGE_INCOMPLETE');
    expect(await authenticated().send({ confirm: 'DELETE' }).expect(200)).toBeTruthy();
  });
});
