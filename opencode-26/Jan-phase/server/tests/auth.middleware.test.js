
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import crypto from 'node:crypto';
import express from 'express';
import attachUser, {
  parseAuthorizedParties,
  parseClerkIssuer,
  validateClerkAuthConfig,
} from '../src/middleware/attachUser.js';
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

it('attachUser exports function and does not attach x-user-id without valid token', async () => {
  expect(typeof attachUser).toBe('function');
  const req = { headers: { 'x-user-id': 'spoofed_user' } };
  let nextCalled = false;
  await attachUser(req, {}, () => {
    nextCalled = true;
  });
  expect(nextCalled).toBe(true);
  expect(req.user).toBe(null);
});

it('accepts valid token, rejects forged/expired/missing tokens and x-user-id spoofing', async () => {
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
    expect(res.status).toBe(401);

    res = await fetch(`${srv.baseUrl}/api/subscriptions`, {
      headers: { 'x-user-id': 'user_alice' },
    });
    expect(res.status).toBe(401);

    res = await fetch(`${srv.baseUrl}/api/subscriptions`, {
      headers: {
        Authorization: `Bearer ${forgedToken}`,
        'x-user-id': 'user_alice',
      },
    });
    expect(res.status).toBe(401);

    res = await fetch(`${srv.baseUrl}/api/subscriptions`, {
      headers: { Authorization: `Bearer ${expiredToken}` },
    });
    expect(res.status).toBe(401);

    res = await fetch(`${srv.baseUrl}/api/subscriptions`, {
      headers: { Authorization: `Bearer ${validAliceToken}` },
    });
    expect(res.status).toBe(200);
    const subsBody = await res.json();
    expect(subsBody.items.map((i) => i.id)).toEqual(['sub_1']);

    for (const [kind, bobId] of [
      ['subscriptions', 'sub_2'],
      ['analytics', 'an_2'],
      ['alerts', 'al_2'],
    ]) {
      const forbiddenRes = await fetch(`${srv.baseUrl}/api/${kind}/${bobId}`, {
        headers: { Authorization: `Bearer ${validAliceToken}` },
      });
      expect(forbiddenRes.status).toBe(403);
    }

    const healthRes = await fetch(`${srv.baseUrl}/`);
    expect(healthRes.status).toBe(200);

    const oauthRes = await fetch(`${srv.baseUrl}/api/gmail/callback?state=abc123`);
    expect(oauthRes.status).toBe(200);
  } finally {
    await srv.close();
  }
});



function createRs256Jwt(payload, privateKey, headerOverrides = {}) {
  const header = { alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA', ...headerOverrides };
  const signingInput = `${base64Url(header)}.${base64Url(payload)}`;
  const signature = crypto
    .sign('RSA-SHA256', Buffer.from(signingInput), privateKey)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  return `${signingInput}.${signature}`;
}

describe('attachUser + requireAuth real Clerk RS256 verification', () => {
  const originalJwtKey = process.env.CLERK_JWT_KEY;
  const originalSecretKey = process.env.CLERK_SECRET_KEY;
  const originalAzp = process.env.CLERK_AUTHORIZED_PARTIES;
  const originalIssuer = process.env.CLERK_ISSUER;
  const originalSkew = process.env.CLERK_CLOCK_SKEW_MS;

  afterEach(() => {
    if (originalJwtKey === undefined) delete process.env.CLERK_JWT_KEY;
    else process.env.CLERK_JWT_KEY = originalJwtKey;
    if (originalSecretKey === undefined) delete process.env.CLERK_SECRET_KEY;
    else process.env.CLERK_SECRET_KEY = originalSecretKey;
    if (originalAzp === undefined) delete process.env.CLERK_AUTHORIZED_PARTIES;
    else process.env.CLERK_AUTHORIZED_PARTIES = originalAzp;
    if (originalIssuer === undefined) delete process.env.CLERK_ISSUER;
    else process.env.CLERK_ISSUER = originalIssuer;
    if (originalSkew === undefined) delete process.env.CLERK_CLOCK_SKEW_MS;
    else process.env.CLERK_CLOCK_SKEW_MS = originalSkew;
  });

  it('verifies valid RS256 tokens, handles clock skew, and rejects forged/expired/malformed/x-user-id requests', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const { privateKey: wrongPrivateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    process.env.CLERK_JWT_KEY = publicKey;
    delete process.env.CLERK_SECRET_KEY;
    process.env.CLERK_AUTHORIZED_PARTIES = 'http://localhost:3000';
    process.env.CLERK_CLOCK_SKEW_MS = '5000';

    const testApp = express();
    testApp.use(attachUser);
    testApp.get('/protected', requireAuth, (req, res) => {
      res.status(200).json({ userId: req.user.id });
    });

    const now = Math.floor(Date.now() / 1000);
    const validToken = createRs256Jwt(
      {
        sub: 'user_alice',
        iss: 'https://clerk.example.com',
        azp: 'http://localhost:3000',
        iat: now - 10,
        nbf: now - 10,
        exp: now + 300,
      },
      privateKey,
    );
    const withinSkewToken = createRs256Jwt(
      {
        sub: 'user_alice',
        iss: 'https://clerk.example.com',
        azp: 'http://localhost:3000',
        iat: now - 30,
        nbf: now - 30,
        exp: now - 1,
      },
      privateKey,
    );
    const expiredToken = createRs256Jwt(
      {
        sub: 'user_alice',
        iss: 'https://clerk.example.com',
        azp: 'http://localhost:3000',
        iat: now - 300,
        nbf: now - 300,
        exp: now - 60,
      },
      privateKey,
    );
    const forgedToken = createRs256Jwt(
      {
        sub: 'user_alice',
        iss: 'https://clerk.example.com',
        azp: 'http://localhost:3000',
        iat: now - 10,
        exp: now + 300,
      },
      wrongPrivateKey,
    );

    const validRes = await request(testApp)
      .get('/protected')
      .set('Authorization', `Bearer ${validToken}`);
    expect(validRes.status).toBe(200);
    expect(validRes.body).toEqual({ userId: 'user_alice' });

    const skewRes = await request(testApp)
      .get('/protected')
      .set('Authorization', `Bearer ${withinSkewToken}`);
    expect(skewRes.status).toBe(200);

    const expiredRes = await request(testApp)
      .get('/protected')
      .set('Authorization', `Bearer ${expiredToken}`);
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.body.error.code).toBe('TOKEN_EXPIRED');

    const forgedWithSpoofRes = await request(testApp)
      .get('/protected')
      .set('Authorization', `Bearer ${forgedToken}`)
      .set('x-user-id', 'user_alice');
    expect(forgedWithSpoofRes.status).toBe(401);
    expect(forgedWithSpoofRes.body.error.code).toBe('INVALID_TOKEN');

    const malformedRes = await request(testApp)
      .get('/protected')
      .set('Authorization', 'Basic abc123')
      .set('x-user-id', 'user_alice');
    expect(malformedRes.status).toBe(401);
    expect(malformedRes.body.error.code).toBe('INVALID_AUTH_HEADER');

    const spoofOnlyRes = await request(testApp)
      .get('/protected')
      .set('x-user-id', 'user_alice');
    expect(spoofOnlyRes.status).toBe(401);
    expect(spoofOnlyRes.body.error.code).toBe('UNAUTHORIZED');
  });

  it('rejects unauthenticated and forged requests on analytics and alerts routes on app', async () => {
    const { publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    process.env.CLERK_JWT_KEY = publicKey;
    delete process.env.CLERK_SECRET_KEY;
    process.env.CLERK_AUTHORIZED_PARTIES = 'http://localhost:3000';

    for (const path of ['/api/subscriptions', '/api/analytics/overview', '/api/alerts/rules']) {
      const noAuthRes = await request(app).get(path).set('x-user-id', 'user_alice');
      expect(noAuthRes.status).toBe(401);
      expect(noAuthRes.body.error.code).toBe('UNAUTHORIZED');

      const badBearerRes = await request(app)
        .get(path)
        .set('Authorization', 'Bearer not.a.valid.jwt')
        .set('x-user-id', 'user_alice');
      expect(badBearerRes.status).toBe(401);
      expect(badBearerRes.body.error.code).toBe('INVALID_TOKEN');
    }
  });

  it('fails closed when CLERK_AUTHORIZED_PARTIES is missing/empty and rejects wrong azp or iss', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    process.env.CLERK_JWT_KEY = publicKey;
    delete process.env.CLERK_SECRET_KEY;
    process.env.CLERK_AUTHORIZED_PARTIES = 'http://localhost:3000, https://subsentry.app/';
    process.env.CLERK_ISSUER = 'https://clerk.example.com/';

    expect(parseAuthorizedParties()).toEqual(['http://localhost:3000', 'https://subsentry.app']);
    expect(parseClerkIssuer()).toBe('https://clerk.example.com');
    expect(validateClerkAuthConfig()).toEqual({
      authorizedParties: ['http://localhost:3000', 'https://subsentry.app'],
      issuer: 'https://clerk.example.com',
    });

    const testApp = express();
    testApp.use(attachUser);
    testApp.get('/protected', requireAuth, (req, res) => {
      res.status(200).json({ userId: req.user.id });
    });

    const now = Math.floor(Date.now() / 1000);
    const validToken = createRs256Jwt(
      {
        sub: 'user_alice',
        iss: 'https://clerk.example.com',
        azp: 'https://subsentry.app',
        iat: now - 10,
        exp: now + 300,
      },
      privateKey,
    );
    const wrongAzpToken = createRs256Jwt(
      {
        sub: 'user_alice',
        iss: 'https://clerk.example.com',
        azp: 'https://evil.example.com',
        iat: now - 10,
        exp: now + 300,
      },
      privateKey,
    );
    const wrongIssToken = createRs256Jwt(
      {
        sub: 'user_alice',
        iss: 'https://untrusted-issuer.example.com',
        azp: 'https://subsentry.app',
        iat: now - 10,
        exp: now + 300,
      },
      privateKey,
    );

    const okRes = await request(testApp)
      .get('/protected')
      .set('Authorization', `Bearer ${validToken}`);
    expect(okRes.status).toBe(200);
    expect(okRes.body).toEqual({ userId: 'user_alice' });

    const badAzpRes = await request(testApp)
      .get('/protected')
      .set('Authorization', `Bearer ${wrongAzpToken}`);
    expect(badAzpRes.status).toBe(401);
    expect(badAzpRes.body.error.code).toBe('INVALID_TOKEN');

    const badIssRes = await request(testApp)
      .get('/protected')
      .set('Authorization', `Bearer ${wrongIssToken}`);
    expect(badIssRes.status).toBe(401);
    expect(badIssRes.body.error.code).toBe('INVALID_TOKEN_ISSUER');

    // Missing CLERK_AUTHORIZED_PARTIES must fail closed at both startup validation and middleware.
    delete process.env.CLERK_AUTHORIZED_PARTIES;
    expect(() => validateClerkAuthConfig()).toThrow(/CLERK_AUTHORIZED_PARTIES/);

    const missingAzpRes = await request(testApp)
      .get('/protected')
      .set('Authorization', `Bearer ${validToken}`);
    expect(missingAzpRes.status).toBe(401);
    expect(missingAzpRes.body.error.code).toBe('AUTH_CONFIG_ERROR');

    // Malformed origin must be rejected by startup validation.
    process.env.CLERK_AUTHORIZED_PARTIES = 'https://*.example.com';
    expect(() => validateClerkAuthConfig()).toThrow(/Invalid authorized party origin/);
  });
});
