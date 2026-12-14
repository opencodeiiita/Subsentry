import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';

import attachUser from '../src/middleware/attachUser.js';
import requireAuth from '../src/middleware/requireAuth.js';
import app from '../src/app.js';
const ISSUER = 'https://test.clerk.accounts.dev';
const AUTHORIZED_PARTY = 'http://localhost:3000';

let publicKey;
let privateKey;

const base64url = (value) =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

const createToken = (payload, signingKey = privateKey) => {
  const header = base64url({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD222AAA' });
  const body = base64url(payload);
  const unsignedToken = `${header}.${body}`;

  const signature = sign('RSA-SHA256', Buffer.from(unsignedToken), signingKey)
    .toString('base64url');


  return `${unsignedToken}.${signature}`;
};

const createPayload = (overrides = {}) => ({
  sub: 'user_test_123',
  iss: ISSUER,
  azp: AUTHORIZED_PARTY,
  iat: Math.floor(Date.now() / 1000),
  nbf: Math.floor(Date.now() / 1000) - 5,
  exp: Math.floor(Date.now() / 1000) + 300,
  ...overrides,
});

const runMiddleware = async (token, extraHeaders = {}) => {
  const req = {
    headers: {
      ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
      ...extraHeaders,
    },
  };

  let nextCalled = false;

  await attachUser(req, {}, () => {
    nextCalled = true;
  });

  return { req, nextCalled };
};

describe('Authentication middleware', () => {
  before(() => {
    const keys = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });

    publicKey = keys.publicKey;
    privateKey = keys.privateKey;

    process.env.CLERK_JWT_KEY = publicKey.export({
      type: 'spki',
      format: 'pem',
    }).toString();
    delete process.env.CLERK_SECRET_KEY;

    process.env.CLERK_ISSUER = ISSUER;
    process.env.CLERK_AUTHORIZED_PARTIES = AUTHORIZED_PARTY;
  });

  after(() => {
    delete process.env.CLERK_JWT_KEY;
    delete process.env.CLERK_SECRET_KEY;
    delete process.env.CLERK_ISSUER;
    delete process.env.CLERK_AUTHORIZED_PARTIES;
  });

  it('attaches the verified user ID from a valid token', async () => {
    const token = createToken(createPayload());
    const { req, nextCalled } = await runMiddleware(token);

    assert.equal(req.user.id, 'user_test_123');
    assert.equal(nextCalled, true);
  });

  it('rejects a token signed by an unknown key', async () => {
    const otherKeys = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });

    const token = createToken(createPayload(), otherKeys.privateKey);
    const { req } = await runMiddleware(token);

    assert.equal(req.user, undefined);
  });

  it('rejects an expired token', async () => {
    const token = createToken(createPayload({
      exp: Math.floor(Date.now() / 1000) - 60,
    }));

    const { req } = await runMiddleware(token);

    assert.equal(req.user, undefined);
  });

  it('rejects a token with an incorrect issuer', async () => {
    const token = createToken(createPayload({
      iss: 'https://attacker.example.com',
    }));

    const { req } = await runMiddleware(token);

    assert.equal(req.user, undefined);
  });

  it('rejects a token with an unauthorized party', async () => {
    const token = createToken(createPayload({
      azp: 'https://attacker.example.com',
    }));

    const { req } = await runMiddleware(token);

    assert.equal(req.user, undefined);
  });

  it('does not attach a user for a malformed token', async () => {
    const { req } = await runMiddleware('not-a-valid-jwt');

    assert.equal(req.user, undefined);
  });

  it('does not trust x-user-id without a Bearer token', async () => {
    const { req } = await runMiddleware(undefined, {
      'x-user-id': 'attacker_user',
    });

    assert.equal(req.user, undefined);
  });

  it('does not trust x-user-id alongside an invalid Bearer token', async () => {
    const { req } = await runMiddleware('invalid-token', {
      'x-user-id': 'attacker_user',
    });

    assert.equal(req.user, undefined);
  });

  it('rejects a token that is not active yet', async () => {
    const token = createToken(createPayload({
      nbf: Math.floor(Date.now() / 1000) + 120,
    }));

    const { req } = await runMiddleware(token);

    assert.equal(req.user, undefined);
  });

  it('allows requests without a token to continue without attaching a user', async () => {
    const { req, nextCalled } = await runMiddleware(undefined);

    assert.equal(req.user, undefined);
    assert.equal(nextCalled, true);
  });
});

describe('requireAuth middleware', () => {
  it('returns 401 when no authenticated user exists', () => {
    const req = {};
    let statusCode;
    let responseBody;

    const res = {
      status(code) {
        statusCode = code;
        return this;
      },
      json(body) {
        responseBody = body;
        return this;
      },
    };

    requireAuth(req, res, () => {
      assert.fail('next should not be called');
    });

    assert.equal(statusCode, 401);
    assert.equal(responseBody.error, 'Unauthorized');
  });

  it('allows a verified user to continue', () => {
    const req = { user: { id: 'user_test_123' } };
    let nextCalled = false;

    requireAuth(req, {}, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true);
  });
});


describe('Protected API routes', () => {
  it('returns 401 for unauthenticated requests', async () => {
    const server = app.listen(0);

    try {
      const { port } = server.address();
      const routes = [
        '/api/subscriptions',
        '/api/analytics/overview',
        '/api/alerts/rules',
      ];

      for (const route of routes) {
        const response = await fetch(`http://127.0.0.1:${port}${route}`);

        assert.equal(response.status, 401, `${route} should return 401`);
      }
    } finally {
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });
});
