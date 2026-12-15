import request from 'supertest';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { exportJWK, exportSPKI, generateKeyPair, SignJWT } from 'jose';
import app from '../src/app.js';
import { AlertRule } from '../src/models/AlertRule.js';
import { Subscription } from '../src/models/Subscription.js';

const issuer = 'https://clerk.example.test';
const origin = 'https://app.example.test';
const { privateKey, publicKey } = await generateKeyPair('RS256');
const protectedPaths = ['/api/subscriptions', '/api/analytics/overview', '/api/alerts/rules'];
const jwtKey = await exportSPKI(publicKey);

beforeEach(() => {
  vi.stubEnv('CLERK_JWT_KEY', jwtKey);
  vi.stubEnv('CLERK_ISSUER', issuer);
  vi.stubEnv('CLERK_AUDIENCE', 'subsentry');
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000, ' + origin);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const now = () => Math.floor(Date.now() / 1000);
const sign = (claims = {}, key = privateKey) =>
  new SignJWT({
    sub: 'user_a', iss: issuer, azp: origin, aud: 'subsentry',
    exp: now() + 60, nbf: now() - 5, ...claims,
  }).setProtectedHeader({ alg: 'RS256' }).sign(key);

async function rejected(headers, path = protectedPaths[0]) {
  await request(app).get(path).set(headers).expect(401, { message: 'Unauthorized' });
}

test('protected routes reject missing, malformed and spoofed credentials', async () => {
  for (const path of protectedPaths) {
    await rejected({}, path);
    await rejected({ 'x-user-id': 'user_b' }, path);
    await rejected({ authorization: 'Bearer malformed', 'x-user-id': 'user_b' }, path);
  }
  await rejected({ authorization: 'Basic ' + await sign() });
  await rejected({}, '/api/gmail/status');
});

test('a signature from an untrusted key fails even with x-user-id', async () => {
  const other = await generateKeyPair('RS256');
  const token = await sign({}, other.privateKey);
  await rejected({ authorization: 'Bearer ' + token, 'x-user-id': 'user_a' });
});

test('unknown API groups return 404 while protected routes still require authentication', async () => {
  await request(app).get('/api/subscriptions-extra').set('x-user-id', 'user_a').expect(404);
  await rejected({}, '/API/Subscriptions/item');
  await rejected({}, '/api/gmail/callback/extra');
});

for (const [name, claims] of [
  ['expired within clock tolerance', { exp: now() - 1 }],
  ['missing expiry', { exp: undefined }],
  ['future start', { nbf: now() + 60 }],
  ['missing start', { nbf: undefined }],
  ['wrong issuer', { iss: 'https://other.example.test' }],
  ['wrong audience', { aud: 'other' }],
  ['wrong origin', { azp: 'https://other.example.test' }],
  ['missing origin with allowlist', { azp: undefined }],
  ['missing subject with alternative IDs', { sub: undefined, userId: 'user_b', uid: 'user_b' }],
  ['blank subject', { sub: ' ' }],
]) {
  test('rejects ' + name, async () => {
    await rejected({ authorization: 'Bearer ' + await sign(claims) });
  });
}

test('valid tokens scope subscriptions, both analytics queries and alerts to the signed user', async () => {
  // Exercise the real routes and controllers, replacing only the database calls.
  const owners = [];
  vi.spyOn(Subscription, 'find').mockImplementation(filter => {
    owners.push(filter.userId);
    return { sort() { return this; }, select: () => [], lean: () => [] };
  });
  vi.spyOn(Subscription, 'aggregate').mockImplementation(pipeline => {
    owners.push(pipeline[0].$match.userId);
    return [];
  });
  vi.spyOn(AlertRule, 'findOne').mockImplementation(filter => {
    owners.push(filter.userId);
    return filter;
  });

  for (const [sub, other] of [['user_a', 'user_b'], ['user_b', 'user_a']]) {
    const headers = {
      authorization: 'Bearer ' + await sign({ sub, nbf: now() + 3 }),
      'x-user-id': other,
    };
    for (const path of protectedPaths) {
      await request(app).get(path + '?userId=' + other).set(headers).expect(200);
    }
    expect(owners.splice(0)).toEqual(Array(5).fill(sub));
  }
});

test("a signed user cannot delete another user's subscription", async () => {
  const record = { _id: 'item', userId: 'user_b' };
  vi.spyOn(Subscription, 'findOneAndDelete').mockImplementation(filter =>
    !filter.userId || filter.userId === record.userId ? record : null);
  await request(app).delete('/api/subscriptions/item')
    .set('Authorization', 'Bearer ' + await sign())
    .set('x-user-id', record.userId)
    .expect(404);
});

test('missing keys fail closed and Clerk JWKS verifies a signed subject', async () => {
  // Use a fresh key cache and intercept the Clerk request locally.
  const { default: attachUser } = await import('../src/middleware/attachUser.js?jwks');
  vi.stubEnv('CLERK_JWT_KEY', undefined);
  vi.stubEnv('CLERK_SECRET_KEY', undefined);
  const req = { method: 'GET', path: protectedPaths[0], headers: {
    authorization: 'Bearer ' + await sign(),
  } };
  const res = { status(code) { this.statusCode = code; return this; }, json() {} };
  const next = vi.fn();
  await attachUser(req, res, next);
  expect(res.statusCode).toBe(401);
  expect(next).not.toHaveBeenCalled();

  vi.stubEnv('CLERK_SECRET_KEY', 'test-only');
  const jwk = await exportJWK(publicKey);
  const lookup = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ keys: [jwk] }));
  await attachUser(req, res, next);
  expect(lookup).toHaveBeenCalledTimes(1);
  const [url, options] = lookup.mock.calls[0];
  expect(String(url)).toBe('https://api.clerk.com/v1/jwks');
  expect(options.headers.get('authorization')).toBe('Bearer test-only');
  expect(next).toHaveBeenCalledTimes(1);
  expect(req.user).toEqual({ id: 'user_a' });
});

test('health and Gmail OAuth callback remain public', async () => {
  await request(app).get('/').expect(200, 'SubSentry API running');
  await request(app).get('/api/gmail/callback?error=access_denied')
    .expect(302)
    .expect('Location', /gmail=denied/);
});
