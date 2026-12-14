import { describe, it, beforeAll as before, afterAll as after, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { Duplex } from 'node:stream';
import express from 'express';

import attachUser from '../src/middleware/attachUser.js';
import requireAuth from '../src/middleware/requireAuth.js';
import app from '../src/app.js';

const ISSUER = 'clerk-subsentry-issuer';
const WRONG_ISSUER = 'untrusted-issuer';
const AUTHORIZED_PARTY = 'http://localhost:3000';
const WRONG_PARTY = 'http://localhost:9999';
const CLERK_SESSION_TOKEN_CATEGORY = 'cl_B7d4PD111AAA';

const { publicKey: legitPublicKey, privateKey: legitPrivateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const { privateKey: attackerPrivateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const base64UrlEncode = (input) => {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
};

const signJwt = (payload, privateKey = legitPrivateKey, headerOverrides = {}) => {
  const header = {
    alg: 'RS256',
    typ: 'JWT',
    kid: 'ins_test_key_1',
    cat: CLERK_SESSION_TOKEN_CATEGORY,
    ...headerOverrides,
  };
  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  if (header.alg === 'none') {
    return `${signingInput}.`;
  }

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(privateKey);
  return `${signingInput}.${base64UrlEncode(signature)}`;
};

const createMockRes = () => ({
  statusCode: 200,
  body: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(payload) {
    this.body = payload;
    return this;
  },
});

const runMiddlewareChain = async (headers = {}) => {
  const req = { headers };
  const res = createMockRes();
  let attachNextCalled = false;
  let requireNextCalled = false;

  await attachUser(req, res, () => {
    attachNextCalled = true;
  });

  if (attachNextCalled) {
    requireAuth(req, res, () => {
      requireNextCalled = true;
    });
  }

  return { req, res, attachNextCalled, requireNextCalled };
};

const injectRequest = (expressApp, method, url, headers = {}) =>
  new Promise((resolve, reject) => {
    const socket = new Duplex({
      read() {},
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    socket.remoteAddress = '127.0.0.1';

    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = url;
    req.headers = Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])
    );
    req.push(null);

    const res = new http.ServerResponse(req);
    res.assignSocket(socket);

    const chunks = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);

    res.write = (chunk, encoding, cb) => {
      if (chunk) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      }
      return origWrite(chunk, encoding, cb);
    };

    res.end = (chunk, encoding, cb) => {
      if (chunk) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try {
        json = JSON.parse(raw);
      } catch {
        json = null;
      }
      const result = { status: res.statusCode, text: raw, json, headers: res.getHeaders() };
      origEnd(chunk, encoding, cb);
      resolve(result);
      return res;
    };

    expressApp(req, res, (err) => {
      if (err) {
        reject(err);
      }
    });
  });

describe('Clerk JWT Authentication Middleware (#401)', () => {
  const savedEnv = {};

  before(() => {
    savedEnv.CLERK_JWT_KEY = process.env.CLERK_JWT_KEY;
    savedEnv.CLERK_SECRET_KEY = process.env.CLERK_SECRET_KEY;
    savedEnv.CLERK_ISSUER = process.env.CLERK_ISSUER;
    savedEnv.CLERK_AUTHORIZED_PARTIES = process.env.CLERK_AUTHORIZED_PARTIES;
    savedEnv.CLERK_CLOCK_SKEW_MS = process.env.CLERK_CLOCK_SKEW_MS;
  });

  beforeEach(() => {
    process.env.CLERK_JWT_KEY = legitPublicKey;
    delete process.env.CLERK_SECRET_KEY;
    process.env.CLERK_ISSUER = ISSUER;
    process.env.CLERK_AUTHORIZED_PARTIES = AUTHORIZED_PARTY;
    process.env.CLERK_CLOCK_SKEW_MS = '5000';
  });

  after(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it('accepts a cryptographically valid Clerk RS256 JWT and populates req.user.id', async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = signJwt({
      sub: 'user_alice_123',
      sid: 'sess_abc',
      iss: ISSUER,
      azp: AUTHORIZED_PARTY,
      iat: now - 10,
      nbf: now - 10,
      exp: now + 300,
    });

    const { req, res, requireNextCalled } = await runMiddlewareChain({
      authorization: `Bearer ${token}`,
    });

    assert.equal(requireNextCalled, true);
    assert.equal(res.statusCode, 200);
    assert.equal(req.user.id, 'user_alice_123');
    assert.equal(req.user.issuer, ISSUER);
  });

  it('rejects a forged JWT signed with a different private key with 401', async () => {
    const now = Math.floor(Date.now() / 1000);
    const forged = signJwt(
      {
        sub: 'user_victim_999',
        iss: ISSUER,
        azp: AUTHORIZED_PARTY,
        iat: now - 10,
        nbf: now - 10,
        exp: now + 300,
      },
      attackerPrivateKey
    );

    const { req, res, requireNextCalled } = await runMiddlewareChain({
      authorization: `Bearer ${forged}`,
    });

    assert.equal(requireNextCalled, false);
    assert.equal(req.user, undefined);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.error, 'Unauthorized');
  });

  it('rejects a tampered JWT payload with 401', async () => {
    const now = Math.floor(Date.now() / 1000);
    const validToken = signJwt({
      sub: 'user_alice_123',
      iss: ISSUER,
      azp: AUTHORIZED_PARTY,
      iat: now - 10,
      nbf: now - 10,
      exp: now + 300,
    });

    const parts = validToken.split('.');
    const tamperedPayload = base64UrlEncode(
      JSON.stringify({
        sub: 'user_victim_999',
        iss: ISSUER,
        azp: AUTHORIZED_PARTY,
        iat: now - 10,
        nbf: now - 10,
        exp: now + 300,
      })
    );
    const tamperedToken = `${parts[0]}.${tamperedPayload}.${parts[2]}`;

    const { req, res, requireNextCalled } = await runMiddlewareChain({
      authorization: `Bearer ${tamperedToken}`,
    });

    assert.equal(requireNextCalled, false);
    assert.equal(req.user, undefined);
    assert.equal(res.statusCode, 401);
  });

  it('rejects an expired JWT beyond clock skew tolerance with 401', async () => {
    const now = Math.floor(Date.now() / 1000);
    const expired = signJwt({
      sub: 'user_alice_123',
      iss: ISSUER,
      azp: AUTHORIZED_PARTY,
      iat: now - 600,
      nbf: now - 600,
      exp: now - 60,
    });

    const { req, res, requireNextCalled } = await runMiddlewareChain({
      authorization: `Bearer ${expired}`,
    });

    assert.equal(requireNextCalled, false);
    assert.equal(req.user, undefined);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.code, 'TOKEN_EXPIRED');
  });

  it('handles small clock skew tolerance cleanly without accepting stale or future-nbf tokens', async () => {
    const now = Math.floor(Date.now() / 1000);
    const slightlyExpiredWithinSkew = signJwt({
      sub: 'user_alice_123',
      iss: ISSUER,
      azp: AUTHORIZED_PARTY,
      iat: now - 60,
      nbf: now - 60,
      exp: now - 2,
    });

    const withinSkew = await runMiddlewareChain({
      authorization: `Bearer ${slightlyExpiredWithinSkew}`,
    });
    assert.equal(withinSkew.requireNextCalled, true);
    assert.equal(withinSkew.req.user.id, 'user_alice_123');

    const futureNbf = signJwt({
      sub: 'user_alice_123',
      iss: ISSUER,
      azp: AUTHORIZED_PARTY,
      iat: now,
      nbf: now + 60,
      exp: now + 300,
    });

    const notYetValid = await runMiddlewareChain({
      authorization: `Bearer ${futureNbf}`,
    });
    assert.equal(notYetValid.requireNextCalled, false);
    assert.equal(notYetValid.res.statusCode, 401);
  });

  it('rejects JWTs with an unexpected issuer or unauthorized party (azp)', async () => {
    const now = Math.floor(Date.now() / 1000);
    const wrongIssuer = signJwt({
      sub: 'user_alice_123',
      iss: WRONG_ISSUER,
      azp: AUTHORIZED_PARTY,
      iat: now - 10,
      nbf: now - 10,
      exp: now + 300,
    });

    const issRes = await runMiddlewareChain({ authorization: `Bearer ${wrongIssuer}` });
    assert.equal(issRes.requireNextCalled, false);
    assert.equal(issRes.req.user, undefined);
    assert.equal(issRes.res.statusCode, 401);
    assert.equal(issRes.res.body.code, 'INVALID_ISSUER');

    const wrongAzp = signJwt({
      sub: 'user_alice_123',
      iss: ISSUER,
      azp: WRONG_PARTY,
      iat: now - 10,
      nbf: now - 10,
      exp: now + 300,
    });

    const azpRes = await runMiddlewareChain({ authorization: `Bearer ${wrongAzp}` });
    assert.equal(azpRes.requireNextCalled, false);
    assert.equal(azpRes.req.user, undefined);
    assert.equal(azpRes.res.statusCode, 401);
  });

  it('fails closed with 401 when neither CLERK_JWT_KEY nor CLERK_SECRET_KEY is configured', async () => {
    delete process.env.CLERK_JWT_KEY;
    delete process.env.CLERK_SECRET_KEY;

    const now = Math.floor(Date.now() / 1000);
    const token = signJwt({
      sub: 'user_alice_123',
      iss: ISSUER,
      azp: AUTHORIZED_PARTY,
      iat: now - 10,
      nbf: now - 10,
      exp: now + 300,
    });

    const { req, res, requireNextCalled } = await runMiddlewareChain({
      authorization: `Bearer ${token}`,
    });

    assert.equal(requireNextCalled, false);
    assert.equal(req.user, undefined);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.code, 'AUTH_NOT_CONFIGURED');
  });

  it('rejects malformed tokens, alg:none tokens, and raw strings (no || token fallback)', async () => {
    const now = Math.floor(Date.now() / 1000);
    const algNoneToken = signJwt(
      { sub: 'user_victim_999', iss: ISSUER, exp: now + 300 },
      legitPrivateKey,
      { alg: 'none' }
    );

    const badHeaders = [
      { authorization: 'Bearer not-a-jwt-string' },
      { authorization: 'Bearer only.two' },
      { authorization: `Bearer ${algNoneToken}` },
      { authorization: 'Bearer ' },
      { authorization: 'Basic dXNlcjpwYXNz' },
    ];

    for (const headers of badHeaders) {
      const { req, res, requireNextCalled } = await runMiddlewareChain(headers);
      assert.equal(requireNextCalled, false);
      assert.equal(req.user, undefined);
      assert.equal(res.statusCode, 401);
    }
  });

  it('rejects missing Authorization header with 401', async () => {
    const { req, res, requireNextCalled } = await runMiddlewareChain({});
    assert.equal(requireNextCalled, false);
    assert.equal(req.user, undefined);
    assert.equal(res.statusCode, 401);
  });

  it('completely ignores x-user-id header alone and rejects with 401', async () => {
    const { req, res, requireNextCalled } = await runMiddlewareChain({
      'x-user-id': 'user_victim_999',
    });

    assert.equal(requireNextCalled, false);
    assert.equal(req.user, undefined);
    assert.equal(res.statusCode, 401);
  });

  it('rejects request with both invalid Bearer token and valid-looking x-user-id header with 401', async () => {
    const { req, res, requireNextCalled } = await runMiddlewareChain({
      authorization: 'Bearer invalid.jwt.token',
      'x-user-id': 'user_victim_999',
    });

    assert.equal(requireNextCalled, false);
    assert.equal(req.user, undefined);
    assert.equal(res.statusCode, 401);
  });

  it('keeps public GET / and GET /api/gmail/callback accessible without Bearer auth while blocking protected routes', async () => {
    const health = await injectRequest(app, 'GET', '/');
    assert.equal(health.status, 200);
    assert.match(health.text, /SubSentry API running/);

    const callback = await injectRequest(app, 'GET', '/api/gmail/callback?error=access_denied');
    assert.notEqual(callback.status, 401);

    const protectedPaths = [
      '/api/subscriptions',
      '/api/analytics/overview',
      '/api/alerts/rules',
    ];

    for (const path of protectedPaths) {
      const spoofed = await injectRequest(app, 'GET', path, {
        'x-user-id': 'user_victim_999',
      });
      assert.equal(spoofed.status, 401, `Expected 401 for x-user-id spoof on ${path}`);

      const forged = await injectRequest(app, 'GET', path, {
        authorization: 'Bearer forged.token.value',
        'x-user-id': 'user_victim_999',
      });
      assert.equal(forged.status, 401, `Expected 401 for invalid Bearer + x-user-id on ${path}`);
    }
  });

  it('proves one user cannot access another user subscriptions, analytics, or alerts even with x-user-id spoofing', async () => {
    const store = {
      subscriptions: {
        user_alice: [{ id: 'sub_1', name: 'Netflix Alice' }],
        user_bob: [{ id: 'sub_2', name: 'Spotify Bob' }],
      },
      analytics: {
        user_alice: { monthlyTotal: 15 },
        user_bob: { monthlyTotal: 99 },
      },
      alerts: {
        user_alice: [{ id: 'alert_1', daysBefore: 3 }],
        user_bob: [{ id: 'alert_2', daysBefore: 7 }],
      },
    };

    const isolatedApp = express();
    isolatedApp.use(attachUser);
    isolatedApp.get('/api/subscriptions', requireAuth, (req, res) =>
      res.json({ owner: req.user.id, data: store.subscriptions[req.user.id] || [] })
    );
    isolatedApp.get('/api/analytics/overview', requireAuth, (req, res) =>
      res.json({ owner: req.user.id, data: store.analytics[req.user.id] || null })
    );
    isolatedApp.get('/api/alerts/rules', requireAuth, (req, res) =>
      res.json({ owner: req.user.id, data: store.alerts[req.user.id] || [] })
    );

    const now = Math.floor(Date.now() / 1000);
    const aliceToken = signJwt({
      sub: 'user_alice',
      iss: ISSUER,
      azp: AUTHORIZED_PARTY,
      iat: now - 10,
      nbf: now - 10,
      exp: now + 300,
    });

    const spoofHeaders = {
      authorization: `Bearer ${aliceToken}`,
      'x-user-id': 'user_bob',
    };

    const subs = await injectRequest(isolatedApp, 'GET', '/api/subscriptions', spoofHeaders);
    assert.equal(subs.status, 200);
    assert.equal(subs.json.owner, 'user_alice');
    assert.deepEqual(subs.json.data, store.subscriptions.user_alice);

    const analytics = await injectRequest(isolatedApp, 'GET', '/api/analytics/overview', spoofHeaders);
    assert.equal(analytics.status, 200);
    assert.equal(analytics.json.owner, 'user_alice');
    assert.deepEqual(analytics.json.data, store.analytics.user_alice);

    const alerts = await injectRequest(isolatedApp, 'GET', '/api/alerts/rules', spoofHeaders);
    assert.equal(alerts.status, 200);
    assert.equal(alerts.json.owner, 'user_alice');
    assert.deepEqual(alerts.json.data, store.alerts.user_alice);

    const forgedBobToken = signJwt(
      {
        sub: 'user_bob',
        iss: ISSUER,
        azp: AUTHORIZED_PARTY,
        iat: now - 10,
        nbf: now - 10,
        exp: now + 300,
      },
      attackerPrivateKey
    );

    for (const path of ['/api/subscriptions', '/api/analytics/overview', '/api/alerts/rules']) {
      const res = await injectRequest(isolatedApp, 'GET', path, {
        authorization: `Bearer ${forgedBobToken}`,
      });
      assert.equal(res.status, 401);
    }
  });
});
