import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { exportJWK, exportSPKI, generateKeyPair, SignJWT } from 'jose';
import app from '../src/app.js';
import { AlertRule } from '../src/models/AlertRule.js';
import { Subscription } from '../src/models/Subscription.js';

const issuer = 'https://clerk.example.test';
const origin = 'https://app.example.test';
const { privateKey, publicKey } = await generateKeyPair('RS256');
const protectedPaths = ['/api/subscriptions', '/api/analytics/overview', '/api/alerts/rules'];
let server;
let baseUrl;

before(async () => {
  process.env.CLERK_JWT_KEY = await exportSPKI(publicKey);
  process.env.CLERK_ISSUER = issuer;
  process.env.CLERK_AUDIENCE = 'subsentry';
  process.env.CLERK_AUTHORIZED_PARTIES = 'http://localhost:3000, ' + origin;
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = 'http://127.0.0.1:' + server.address().port;
});

after(() => server.close());

const now = () => Math.floor(Date.now() / 1000);
const sign = (claims = {}, key = privateKey) =>
  new SignJWT({
    sub: 'user_a', iss: issuer, azp: origin, aud: 'subsentry',
    exp: now() + 60, nbf: now() - 5, ...claims,
  }).setProtectedHeader({ alg: 'RS256' }).sign(key);

const request = (path, headers = {}, method = 'GET') =>
  fetch(baseUrl + path, { headers, method, redirect: 'manual' });

async function rejected(headers, path = protectedPaths[0]) {
  const response = await request(path, headers);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { message: 'Unauthorized' });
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

test('valid tokens scope subscriptions, both analytics queries and alerts to the signed user', async t => {
  // Exercise the real routes and controllers, replacing only the database calls.
  const owners = [];
  t.mock.method(Subscription, 'find', filter => {
    owners.push(filter.userId);
    return { sort() { return this; }, select: () => [], lean: () => [] };
  });
  t.mock.method(Subscription, 'aggregate', pipeline => {
    owners.push(pipeline[0].$match.userId);
    return [];
  });
  t.mock.method(AlertRule, 'findOne', filter => {
    owners.push(filter.userId);
    return filter;
  });

  for (const [sub, other] of [['user_a', 'user_b'], ['user_b', 'user_a']]) {
    const headers = {
      authorization: 'Bearer ' + await sign({ sub, nbf: now() + 3 }),
      'x-user-id': other,
    };
    for (const path of protectedPaths) {
      const response = await request(path + '?userId=' + other, headers);
      assert.equal(response.status, 200);
      await response.json();
    }
    assert.deepEqual(owners.splice(0), Array(5).fill(sub));
  }
});

test("a signed user cannot delete another user's subscription", async t => {
  const record = { _id: 'item', userId: 'user_b' };
  t.mock.method(Subscription, 'findOneAndDelete', filter =>
    !filter.userId || filter.userId === record.userId ? record : null);
  const response = await request('/api/subscriptions/item', {
    authorization: 'Bearer ' + await sign(), 'x-user-id': record.userId,
  }, 'DELETE');
  assert.equal(response.status, 404);
});

test('missing keys fail closed and Clerk JWKS verifies a signed subject', async t => {
  // Use a fresh key cache and intercept the Clerk request locally.
  const { default: attachUser } = await import('../src/middleware/attachUser.js?jwks');
  const saved = { ...process.env };
  t.after(() => {
    process.env.CLERK_JWT_KEY = saved.CLERK_JWT_KEY;
    if (saved.CLERK_SECRET_KEY === undefined) delete process.env.CLERK_SECRET_KEY;
    else process.env.CLERK_SECRET_KEY = saved.CLERK_SECRET_KEY;
  });
  delete process.env.CLERK_JWT_KEY;
  delete process.env.CLERK_SECRET_KEY;
  const req = { method: 'GET', path: protectedPaths[0], headers: {
    authorization: 'Bearer ' + await sign(),
  } };
  const res = { status(code) { this.statusCode = code; return this; }, json() {} };
  const next = t.mock.fn();
  await attachUser(req, res, next);
  assert.equal(res.statusCode, 401);
  assert.equal(next.mock.callCount(), 0);

  process.env.CLERK_SECRET_KEY = 'test-only';
  const jwk = await exportJWK(publicKey);
  const lookup = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(String(url), 'https://api.clerk.com/v1/jwks');
    assert.equal(options.headers.get('authorization'), 'Bearer test-only');
    return Response.json({ keys: [jwk] });
  });
  await attachUser(req, res, next);
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(next.mock.callCount(), 1);
  assert.deepEqual(req.user, { id: 'user_a' });
});

test('health and Gmail OAuth callback remain public', async () => {
  const health = await request('/');
  assert.equal(health.status, 200);
  assert.equal(await health.text(), 'SubSentry API running');
  const callback = await request('/api/gmail/callback?error=access_denied');
  assert.equal(callback.status, 302);
  assert.match(callback.headers.get('location'), /gmail=denied/);
});
