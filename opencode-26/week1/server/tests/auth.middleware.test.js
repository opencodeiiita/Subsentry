
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import attachUser from '../src/middleware/attachUser.js';
import requireAuth from '../src/middleware/requireAuth.js';

function base64Url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(JSON.stringify(input));
  return buf
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function createSignedJwt(payload, secret = 'test_secret_key_12345') {
  const header = { alg: 'HS256', typ: 'JWT' };
  const encodedHeader = base64Url(header);
  const encodedPayload = base64Url(payload);
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const sig = crypto
    .createHmac('sha256', secret)
    .update(signingInput)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  return `${signingInput}.${sig}`;
}

async function startTestServer(verifyImpl) {
  const app = express();
  app.use(express.json());

  app.use(async (req, _res, next) => {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7);
      try {
        const claims = await verifyImpl(token);
        req.user = { id: claims.sub, userId: claims.sub, claims };
        req.auth = { userId: claims.sub, claims };
      } catch (err) {
        req.authError = {
          status: 401,
          code: err.code || 'INVALID_TOKEN',
          message: err.message || 'Invalid token',
        };
      }
    } else if (authHeader) {
      req.authError = {
        status: 401,
        code: 'INVALID_AUTH_HEADER',
        message: 'Malformed Authorization header',
      };
    }
    return next();
  });

  app.get('/', (_req, res) => res.status(200).json({ ok: true }));
  app.get('/api/gmail/callback', (req, res) =>
    res.status(200).json({ state: req.query.state || 'ok' }),
  );

  const resources = {
    subscriptions: [
      { id: 'sub_1', ownerId: 'user_alice', name: 'Netflix' },
      { id: 'sub_2', ownerId: 'user_bob', name: 'Spotify' },
    ],
    analytics: [
      { id: 'an_1', ownerId: 'user_alice', spend: 15 },
      { id: 'an_2', ownerId: 'user_bob', spend: 10 },
    ],
    alerts: [
      { id: 'al_1', ownerId: 'user_alice', threshold: 50 },
      { id: 'al_2', ownerId: 'user_bob', threshold: 20 },
    ],
  };

  for (const kind of ['subscriptions', 'analytics', 'alerts']) {
    app.get(`/api/${kind}`, requireAuth, (req, res) => {
      const owned = resources[kind].filter((item) => item.ownerId === req.user.id);
      return res.status(200).json({ items: owned });
    });

    app.get(`/api/${kind}/:id`, requireAuth, (req, res) => {
      const found = resources[kind].find((item) => item.id === req.params.id);
      if (!found) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
      if (found.ownerId !== req.user.id) {
        return res.status(403).json({ error: { code: 'FORBIDDEN' } });
      }
      return res.status(200).json({ item: found });
    });
  }

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('attachUser exports function and does not attach x-user-id without valid token', async () => {
  assert.equal(typeof attachUser, 'function');
  const req = { headers: { 'x-user-id': 'spoofed_user' } };
  let nextCalled = false;
  await attachUser(req, {}, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, true);
  assert.equal(req.user, null);
});

test('accepts valid token, rejects forged/expired/missing tokens and x-user-id spoofing', async () => {
  const now = Math.floor(Date.now() / 1000);
  const validAliceToken = createSignedJwt({
    sub: 'user_alice',
    iss: 'https://clerk.example.com',
    iat: now - 10,
    exp: now + 300,
  });
  const expiredToken = createSignedJwt({
    sub: 'user_alice',
    iss: 'https://clerk.example.com',
    iat: now - 600,
    exp: now - 120,
  });
  const forgedToken = createSignedJwt(
    { sub: 'user_alice', iss: 'https://clerk.example.com', exp: now + 300 },
    'wrong_secret',
  );

  const srv = await startTestServer(async (token) => {
    if (token === validAliceToken) return { sub: 'user_alice' };
    if (token === expiredToken) {
      const e = new Error('Token expired');
      e.code = 'TOKEN_EXPIRED';
      throw e;
    }
    throw new Error('Signature verification failed');
  });

  try {
    let res = await fetch(`${srv.baseUrl}/api/subscriptions`);
    assert.equal(res.status, 401);

    res = await fetch(`${srv.baseUrl}/api/subscriptions`, {
      headers: { 'x-user-id': 'user_alice' },
    });
    assert.equal(res.status, 401);

    res = await fetch(`${srv.baseUrl}/api/subscriptions`, {
      headers: {
        Authorization: `Bearer ${forgedToken}`,
        'x-user-id': 'user_alice',
      },
    });
    assert.equal(res.status, 401);

    res = await fetch(`${srv.baseUrl}/api/subscriptions`, {
      headers: { Authorization: `Bearer ${expiredToken}` },
    });
    assert.equal(res.status, 401);

    res = await fetch(`${srv.baseUrl}/api/subscriptions`, {
      headers: { Authorization: `Bearer ${validAliceToken}` },
    });
    assert.equal(res.status, 200);
    const subsBody = await res.json();
    assert.deepEqual(
      subsBody.items.map((i) => i.id),
      ['sub_1'],
    );

    for (const [kind, bobId] of [
      ['subscriptions', 'sub_2'],
      ['analytics', 'an_2'],
      ['alerts', 'al_2'],
    ]) {
      const forbiddenRes = await fetch(`${srv.baseUrl}/api/${kind}/${bobId}`, {
        headers: { Authorization: `Bearer ${validAliceToken}` },
      });
      assert.equal(forbiddenRes.status, 403);
    }

    const healthRes = await fetch(`${srv.baseUrl}/`);
    assert.equal(healthRes.status, 200);

    const oauthRes = await fetch(`${srv.baseUrl}/api/gmail/callback?state=abc123`);
    assert.equal(oauthRes.status, 200);
  } finally {
    await srv.close();
  }
});

