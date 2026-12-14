import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import attachUser from '../src/middleware/attachUser.js';
import requireAuth from '../src/middleware/requireAuth.js';
import app from '../src/app.js';

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const { privateKey: attackerPrivateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const toBase64Url = (input) =>
  Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

const signJwt = (payload, signingKey = privateKey, headerOverrides = {}) => {
  const header = { alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA', ...headerOverrides };
  const encodedHeader = toBase64Url(JSON.stringify(header));
  const encodedPayload = toBase64Url(JSON.stringify(payload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(signingKey);

  return `${signingInput}.${toBase64Url(signature)}`;
};

const createMockRes = () => {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
  };
  return res;
};

const withEnv = async (overrides, fn) => {
  const previous = {};
  for (const key of Object.keys(overrides)) {
    previous[key] = process.env[key];
    if (overrides[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = overrides[key];
    }
  }

  try {
    return await fn();
  } finally {
    for (const key of Object.keys(overrides)) {
      if (previous[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous[key];
      }
    }
  }
};

const baseEnv = {
  CLERK_JWT_KEY: publicKey,
  CLERK_SECRET_KEY: undefined,
  CLERK_AUTHORIZED_PARTIES: 'http://localhost:3000',
  CLERK_ISSUER: 'https://clerk.example.com',
  CLERK_CLOCK_SKEW_MS: '5000',
};

test('valid Clerk RS256 JWT populates req.user.id and passes requireAuth', async () => {
  const now = Math.floor(Date.now() / 1000);
  const token = signJwt({
    sub: 'user_2abc123',
    iss: 'https://clerk.example.com',
    azp: 'http://localhost:3000',
    nbf: now - 10,
    exp: now + 300,
  });

  await withEnv(baseEnv, async () => {
    const req = { headers: { authorization: `Bearer ${token}` } };
    const res = createMockRes();
    let nextCalled = false;

    await attachUser(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true);
    assert.deepEqual(req.user, { id: 'user_2abc123' });

    let authNextCalled = false;
    requireAuth(req, res, () => {
      authNextCalled = true;
    });
    assert.equal(authNextCalled, true);
  });
});

test('forged signature JWT is rejected with 401 and never sets req.user', async () => {
  const now = Math.floor(Date.now() / 1000);
  const forgedToken = signJwt(
    {
      sub: 'user_victim',
      iss: 'https://clerk.example.com',
      azp: 'http://localhost:3000',
      exp: now + 300,
    },
    attackerPrivateKey
  );

  await withEnv(baseEnv, async () => {
    const req = { headers: { authorization: `Bearer ${forgedToken}` } };
    const res = createMockRes();
    let nextCalled = false;

    await attachUser(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false);
    assert.equal(req.user, undefined);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.message, 'Unauthorized');
  });
});

test('tampered payload on a signed JWT is rejected with 401', async () => {
  const now = Math.floor(Date.now() / 1000);
  const validToken = signJwt({
    sub: 'user_alice',
    iss: 'https://clerk.example.com',
    azp: 'http://localhost:3000',
    exp: now + 300,
  });

  const [header, , signature] = validToken.split('.');
  const swappedPayload = toBase64Url(
    JSON.stringify({
      sub: 'user_bob',
      iss: 'https://clerk.example.com',
      azp: 'http://localhost:3000',
      exp: now + 300,
    })
  );
  const tamperedToken = `${header}.${swappedPayload}.${signature}`;

  await withEnv(baseEnv, async () => {
    const req = { headers: { authorization: `Bearer ${tamperedToken}` } };
    const res = createMockRes();
    let nextCalled = false;

    await attachUser(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false);
    assert.equal(req.user, undefined);
    assert.equal(res.statusCode, 401);
  });
});

test('expired JWT outside clock skew is rejected with 401', async () => {
  const now = Math.floor(Date.now() / 1000);
  const expiredToken = signJwt({
    sub: 'user_2abc123',
    iss: 'https://clerk.example.com',
    azp: 'http://localhost:3000',
    exp: now - 30,
  });

  await withEnv(baseEnv, async () => {
    const req = { headers: { authorization: `Bearer ${expiredToken}` } };
    const res = createMockRes();
    let nextCalled = false;

    await attachUser(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false);
    assert.equal(req.user, undefined);
    assert.equal(res.statusCode, 401);
  });
});

test('recently expired JWT within 5s clock skew is accepted', async () => {
  const now = Math.floor(Date.now() / 1000);
  const slightlyExpiredToken = signJwt({
    sub: 'user_2abc123',
    iss: 'https://clerk.example.com',
    azp: 'http://localhost:3000',
    exp: now - 2,
  });

  await withEnv(baseEnv, async () => {
    const req = { headers: { authorization: `Bearer ${slightlyExpiredToken}` } };
    const res = createMockRes();
    let nextCalled = false;

    await attachUser(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true);
    assert.deepEqual(req.user, { id: 'user_2abc123' });
  });
});

test('JWT with wrong issuer or unauthorized party is rejected with 401', async () => {
  const now = Math.floor(Date.now() / 1000);
  const wrongIssuer = signJwt({
    sub: 'user_2abc123',
    iss: 'https://evil.example.com',
    azp: 'http://localhost:3000',
    exp: now + 300,
  });
  const wrongAzp = signJwt({
    sub: 'user_2abc123',
    iss: 'https://clerk.example.com',
    azp: 'https://evil.example.com',
    exp: now + 300,
  });

  await withEnv(baseEnv, async () => {
    for (const badToken of [wrongIssuer, wrongAzp]) {
      const req = { headers: { authorization: `Bearer ${badToken}` } };
      const res = createMockRes();
      let nextCalled = false;

      await attachUser(req, res, () => {
        nextCalled = true;
      });

      assert.equal(nextCalled, false);
      assert.equal(res.statusCode, 401);
    }
  });
});

test('x-user-id header is ignored with no token, with invalid token, and with valid token', async () => {
  const now = Math.floor(Date.now() / 1000);
  const validAliceToken = signJwt({
    sub: 'user_alice',
    iss: 'https://clerk.example.com',
    azp: 'http://localhost:3000',
    exp: now + 300,
  });

  await withEnv(baseEnv, async () => {
    // 1. Only x-user-id -> req.user stays undefined, requireAuth returns 401
    const spoofReq = { headers: { 'x-user-id': 'user_victim' } };
    const spoofRes = createMockRes();
    let nextCalled = false;
    await attachUser(spoofReq, spoofRes, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, true);
    assert.equal(spoofReq.user, undefined);

    requireAuth(spoofReq, spoofRes, () => {
      throw new Error('requireAuth should not call next');
    });
    assert.equal(spoofRes.statusCode, 401);

    // 2. Invalid Bearer token + x-user-id -> immediate 401
    const invalidWithSpoofReq = {
      headers: {
        authorization: 'Bearer not-a-valid-jwt',
        'x-user-id': 'user_victim',
      },
    };
    const invalidWithSpoofRes = createMockRes();
    let invalidNextCalled = false;
    await attachUser(invalidWithSpoofReq, invalidWithSpoofRes, () => {
      invalidNextCalled = true;
    });
    assert.equal(invalidNextCalled, false);
    assert.equal(invalidWithSpoofRes.statusCode, 401);
    assert.equal(invalidWithSpoofReq.user, undefined);

    // 3. Valid Alice JWT + x-user-id victim -> resolves to Alice only
    const crossUserReq = {
      headers: {
        authorization: `Bearer ${validAliceToken}`,
        'x-user-id': 'user_victim',
      },
    };
    const crossUserRes = createMockRes();
    await attachUser(crossUserReq, crossUserRes, () => {});
    assert.deepEqual(crossUserReq.user, { id: 'user_alice' });
  });
});

test('missing verifier keys fails closed with 401 instead of falling back', async () => {
  const now = Math.floor(Date.now() / 1000);
  const token = signJwt({ sub: 'user_alice', exp: now + 300 });

  await withEnv(
    { CLERK_JWT_KEY: undefined, CLERK_SECRET_KEY: undefined },
    async () => {
      const req = { headers: { authorization: `Bearer ${token}` } };
      const res = createMockRes();
      let nextCalled = false;

      await attachUser(req, res, () => {
        nextCalled = true;
      });

      assert.equal(nextCalled, false);
      assert.equal(req.user, undefined);
      assert.equal(res.statusCode, 401);
    }
  );
});

test('Express app enforces auth on subscriptions, analytics, and alerts while keeping / and /api/gmail/callback reachable', async () => {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await withEnv(baseEnv, async () => {
      // Public healthcheck
      const healthRes = await fetch(`${baseUrl}/`);
      assert.equal(healthRes.status, 200);
      assert.equal(await healthRes.text(), 'SubSentry API running');

      // OAuth callback without Bearer token should reach handler (redirect/400), not 401
      const callbackRes = await fetch(`${baseUrl}/api/gmail/callback`, {
        redirect: 'manual',
      });
      assert.notEqual(callbackRes.status, 401);

      // Protected routes reject x-user-id spoofing and forged Bearer tokens
      const protectedEndpoints = [
        '/api/subscriptions',
        '/api/analytics/overview',
        '/api/alerts/rules',
      ];

      const forgedToken = signJwt(
        {
          sub: 'user_victim',
          iss: 'https://clerk.example.com',
          azp: 'http://localhost:3000',
          exp: Math.floor(Date.now() / 1000) + 300,
        },
        attackerPrivateKey
      );

      for (const endpoint of protectedEndpoints) {
        const noAuthRes = await fetch(`${baseUrl}${endpoint}`, {
          headers: { 'x-user-id': 'user_victim' },
        });
        assert.equal(noAuthRes.status, 401, `${endpoint} should reject x-user-id`);

        const forgedRes = await fetch(`${baseUrl}${endpoint}`, {
          headers: {
            authorization: `Bearer ${forgedToken}`,
            'x-user-id': 'user_victim',
          },
        });
        assert.equal(forgedRes.status, 401, `${endpoint} should reject forged JWT`);
      }
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
