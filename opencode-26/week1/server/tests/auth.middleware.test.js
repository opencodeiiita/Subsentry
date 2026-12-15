import { test } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import attachUser, { checkAuthConfig, logVerificationFailure } from '../src/middleware/attachUser.js';
import { TokenVerificationErrorReason } from '@clerk/backend/errors';
import requireAuth from '../src/middleware/requireAuth.js';
import app from '../src/app.js';
import { Subscription } from '../src/models/Subscription.js';
import { AlertRule } from '../src/models/AlertRule.js';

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

// A session token as Clerk issues it for this app, with claims open to overrides
const buildToken = (claims = {}, signingKey = privateKey) =>
  signJwt(
    {
      sub: 'user_2abc123',
      iss: 'https://clerk.example.com',
      azp: 'http://localhost:3000',
      exp: Math.floor(Date.now() / 1000) + 300,
      ...claims,
    },
    signingKey
  );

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

// Collects everything written to the console while fn runs
const captureLogs = async (fn) => {
  const original = { log: console.log, warn: console.warn, error: console.error };
  const entries = [];
  const record = (level) => (...args) => {
    entries.push({ level, text: args.map(String).join(' ') });
  };

  console.log = record('log');
  console.warn = record('warn');
  console.error = record('error');

  try {
    await fn();
  } finally {
    Object.assign(console, original);
  }

  return entries;
};

const runAttachUser = async (authorization, extraHeaders = {}) => {
  const req = { headers: { authorization, ...extraHeaders } };
  const res = createMockRes();
  let nextCalled = false;

  await attachUser(req, res, () => {
    nextCalled = true;
  });

  return { req, res, nextCalled };
};

const withServer = async (fn) => {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
};

const baseEnv = {
  CLERK_JWT_KEY: publicKey,
  CLERK_SECRET_KEY: undefined,
  CLERK_AUTHORIZED_PARTIES: 'http://localhost:3000',
  CLERK_ISSUER: 'https://clerk.example.com',
  CLERK_CLOCK_SKEW_MS: '5000',
};

// Stands in for the database while requests with a valid token reach the controllers:
// every query is recorded and answered with an empty result
const withEmptyDatabase = async (fn) => {
  const queries = [];
  const record = (model, method, answer) => (filter, ...args) => {
    queries.push({ model: model.modelName, method, filter });
    // Mongoose queries are thenable and chainable
    const query = Promise.resolve(typeof answer === 'function' ? answer(filter, args) : answer);
    query.sort = query.select = query.lean = () => query;
    return query;
  };

  const statics = [
    [Subscription, 'find', []],
    [Subscription, 'findOne', null],
    [Subscription, 'findOneAndDelete', null],
    [Subscription, 'aggregate', []],
    [AlertRule, 'findOne', null],
    [AlertRule, 'findOneAndUpdate', (filter, [, update]) => ({ _id: 'rules', userId: filter.userId, ...update.$set })],
  ];
  const originals = statics.map(([model, method]) => [model, method, Object.getOwnPropertyDescriptor(model, method)]);
  const originalSave = Object.getOwnPropertyDescriptor(Subscription.prototype, 'save');

  for (const [model, method, answer] of statics) {
    model[method] = record(model, method, answer);
  }
  Subscription.prototype.save = async function () {
    return this;
  };

  try {
    await fn(queries);
  } finally {
    for (const [model, method, descriptor] of originals) {
      if (descriptor) {
        Object.defineProperty(model, method, descriptor);
      } else {
        delete model[method];
      }
    }
    if (originalSave) {
      Object.defineProperty(Subscription.prototype, 'save', originalSave);
    } else {
      delete Subscription.prototype.save;
    }
  }

  return queries;
};

test('valid Clerk RS256 JWT populates req.user.id and passes requireAuth', async () => {
  const token = buildToken({ sub: 'user_2abc123' });

  await withEnv(baseEnv, async () => {
    const { req, nextCalled } = await runAttachUser(`Bearer ${token}`);

    assert.equal(nextCalled, true);
    assert.deepEqual(req.user, { id: 'user_2abc123' });

    let authNextCalled = false;
    requireAuth(req, createMockRes(), () => {
      authNextCalled = true;
    });
    assert.equal(authNextCalled, true);
  });
});

test('forged signature JWT is rejected with 401 and never sets req.user', async () => {
  const forgedToken = buildToken({ sub: 'user_victim' }, attackerPrivateKey);

  await captureLogs(() =>
    withEnv(baseEnv, async () => {
      const { req, res, nextCalled } = await runAttachUser(`Bearer ${forgedToken}`);

      assert.equal(nextCalled, false);
      assert.equal(req.user, undefined);
      assert.equal(res.statusCode, 401);
      assert.equal(res.body.message, 'Unauthorized');
    })
  );
});

test('tampered payload on a signed JWT is rejected with 401', async () => {
  const validToken = buildToken({ sub: 'user_alice' });

  const [header, , signature] = validToken.split('.');
  const swappedPayload = toBase64Url(
    JSON.stringify({
      sub: 'user_bob',
      iss: 'https://clerk.example.com',
      azp: 'http://localhost:3000',
      exp: Math.floor(Date.now() / 1000) + 300,
    })
  );
  const tamperedToken = `${header}.${swappedPayload}.${signature}`;

  await captureLogs(() =>
    withEnv(baseEnv, async () => {
      const { req, res, nextCalled } = await runAttachUser(`Bearer ${tamperedToken}`);

      assert.equal(nextCalled, false);
      assert.equal(req.user, undefined);
      assert.equal(res.statusCode, 401);
    })
  );
});

test('expired JWT outside clock skew is rejected with 401', async () => {
  const expiredToken = buildToken({ exp: Math.floor(Date.now() / 1000) - 30 });

  await captureLogs(() =>
    withEnv(baseEnv, async () => {
      const { req, res, nextCalled } = await runAttachUser(`Bearer ${expiredToken}`);

      assert.equal(nextCalled, false);
      assert.equal(req.user, undefined);
      assert.equal(res.statusCode, 401);
    })
  );
});

test('recently expired JWT within 5s clock skew is accepted', async () => {
  const slightlyExpiredToken = buildToken({ exp: Math.floor(Date.now() / 1000) - 2 });

  await withEnv(baseEnv, async () => {
    const { req, nextCalled } = await runAttachUser(`Bearer ${slightlyExpiredToken}`);

    assert.equal(nextCalled, true);
    assert.deepEqual(req.user, { id: 'user_2abc123' });
  });
});

test('empty or non-numeric CLERK_CLOCK_SKEW_MS falls back to the default clock skew', async () => {
  // Expired two seconds ago: inside the 5s default skew, outside a zero skew
  const token = buildToken({ exp: Math.floor(Date.now() / 1000) - 2 });

  for (const value of [undefined, '', '   ', 'abc', '-1']) {
    const label = `CLERK_CLOCK_SKEW_MS=${JSON.stringify(value)}`;
    const { req, nextCalled } = await withEnv({ ...baseEnv, CLERK_CLOCK_SKEW_MS: value }, () =>
      runAttachUser(`Bearer ${token}`)
    );

    assert.equal(nextCalled, true, label);
    assert.deepEqual(req.user, { id: 'user_2abc123' }, label);
  }

  // An explicit zero is honoured, so the same token is now too old
  let rejected;
  await captureLogs(async () => {
    rejected = await withEnv({ ...baseEnv, CLERK_CLOCK_SKEW_MS: '0' }, () =>
      runAttachUser(`Bearer ${token}`)
    );
  });

  assert.equal(rejected.nextCalled, false);
  assert.equal(rejected.res.statusCode, 401);
});

test('JWT with a wrong issuer is rejected with 401', async () => {
  const wrongIssuer = buildToken({ iss: 'https://evil.example.com' });

  await captureLogs(() =>
    withEnv(baseEnv, async () => {
      const { req, res, nextCalled } = await runAttachUser(`Bearer ${wrongIssuer}`);

      assert.equal(nextCalled, false);
      assert.equal(res.statusCode, 401);
    })
  );
});

test('JWT with an unauthorized party is rejected with 401', async () => {
  const wrongAzp = buildToken({ azp: 'https://evil.example.com' });

  await captureLogs(() =>
    withEnv(baseEnv, async () => {
      const { req, res, nextCalled } = await runAttachUser(`Bearer ${wrongAzp}`);

      assert.equal(nextCalled, false);
      assert.equal(res.statusCode, 401);
    })
  );
});

test('JWT without an azp claim is rejected when authorized parties are configured', async () => {
  const missingAzp = buildToken({ azp: undefined });

  await captureLogs(() =>
    withEnv(baseEnv, async () => {
      const { nextCalled, res } = await runAttachUser(`Bearer ${missingAzp}`);

      assert.equal(nextCalled, false);
      assert.equal(res.statusCode, 401);
    })
  );
});

test('bearer scheme is case-insensitive while other schemes and empty tokens are rejected', async () => {
  const token = buildToken();

  await withEnv(baseEnv, async () => {
    for (const scheme of ['Bearer', 'bearer', 'BEARER']) {
      const { req, nextCalled } = await runAttachUser(`${scheme}   ${token}`);

      assert.equal(nextCalled, true, scheme);
      assert.deepEqual(req.user, { id: 'user_2abc123' }, scheme);
    }
  });

  const rejected = [
    ['Basic abc123', 'Invalid authorization header'],
    ['Bearer', 'Invalid authorization header'],
    ['Bearer ', 'Missing bearer token'],
  ];

  await withEnv(baseEnv, async () => {
    for (const [header, error] of rejected) {
      const { req, res, nextCalled } = await runAttachUser(header);

      assert.equal(nextCalled, false, header);
      assert.equal(res.statusCode, 401, header);
      assert.equal(res.body.error, error, header);
      assert.equal(req.user, undefined, header);
    }
  });
});

test('x-user-id header alone does not authenticate the request', async () => {
  await withEnv(baseEnv, async () => {
    const req = { headers: { 'x-user-id': 'user_victim' } };
    const res = createMockRes();
    let attachNextCalled = false;

    await attachUser(req, res, () => {
      attachNextCalled = true;
    });
    assert.equal(attachNextCalled, true);
    assert.equal(req.user, undefined);

    let authNextCalled = false;
    requireAuth(req, res, () => {
      authNextCalled = true;
    });
    assert.equal(authNextCalled, false);
    assert.equal(res.statusCode, 401);
  });
});

test('x-user-id header does not rescue an invalid bearer token', async () => {
  await captureLogs(() =>
    withEnv(baseEnv, async () => {
      const { req, res, nextCalled } = await runAttachUser('Bearer not-a-valid-jwt', {
        'x-user-id': 'user_victim',
      });

      assert.equal(nextCalled, false);
      assert.equal(res.statusCode, 401);
      assert.equal(req.user, undefined);
    })
  );
});

test('x-user-id header cannot override the subject of a valid bearer token', async () => {
  const validAliceToken = buildToken({ sub: 'user_alice' });

  const { req, nextCalled } = await withEnv(baseEnv, () =>
    runAttachUser(`Bearer ${validAliceToken}`, { 'x-user-id': 'user_victim' })
  );

  assert.equal(nextCalled, true);
  assert.deepEqual(req.user, { id: 'user_alice' });
});

test('missing verifier keys fails closed with 401 instead of falling back', async () => {
  const token = buildToken({ sub: 'user_alice' });

  const { req, res, nextCalled } = await withEnv(
    { CLERK_JWT_KEY: undefined, CLERK_SECRET_KEY: undefined },
    () => runAttachUser(`Bearer ${token}`)
  );

  assert.equal(nextCalled, false);
  assert.equal(req.user, undefined);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.error, 'Authentication verifier is not configured');
});

test('rejected tokens are logged by reason without logging the token or its claims', async () => {
  const forgedToken = buildToken({ sub: 'user_victim' }, attackerPrivateKey);

  const logs = await captureLogs(() => withEnv(baseEnv, () => runAttachUser(`Bearer ${forgedToken}`)));

  assert.equal(logs.length, 1);
  assert.equal(logs[0].level, 'warn');
  assert.match(logs[0].text, /token-invalid-signature/);
  assert.ok(!logs[0].text.includes(forgedToken));
  assert.ok(!logs[0].text.includes('user_victim'));
});

test('verification failures caused by server configuration are logged as errors by reason only', async () => {
  const logs = await captureLogs(() =>
    logVerificationFailure({
      reason: TokenVerificationErrorReason.RemoteJWKFailedToLoad,
      message: 'Error loading Clerk JWKS from https://api.clerk.com/v1/jwks with code=500',
    })
  );

  assert.equal(logs.length, 1);
  assert.equal(logs[0].level, 'error');
  assert.match(logs[0].text, /jwk-remote-failed-to-load/);
  assert.match(logs[0].text, /CLERK_JWT_KEY/);
  assert.ok(!logs[0].text.includes('api.clerk.com'));
});

test('checkAuthConfig reports a missing or malformed verifier without logging key material', async () => {
  const missing = await captureLogs(() =>
    withEnv({ CLERK_JWT_KEY: undefined, CLERK_SECRET_KEY: undefined }, () => checkAuthConfig())
  );

  assert.equal(missing.length, 1);
  assert.equal(missing[0].level, 'error');
  assert.match(missing[0].text, /CLERK_JWT_KEY/);
  assert.match(missing[0].text, /CLERK_SECRET_KEY/);

  for (const jwtKey of ['not-a-public-key', privateKey]) {
    const label = jwtKey === privateKey ? 'a private key' : 'a non-PEM value';
    const malformed = await captureLogs(() =>
      withEnv({ ...baseEnv, CLERK_JWT_KEY: jwtKey }, () => checkAuthConfig())
    );

    assert.equal(malformed.length, 1, label);
    assert.equal(malformed[0].level, 'error', label);
    assert.match(malformed[0].text, /CLERK_JWT_KEY/, label);
    assert.ok(!malformed[0].text.includes(jwtKey), label);
  }

  const valid = await captureLogs(() => withEnv(baseEnv, () => checkAuthConfig()));
  assert.equal(valid.length, 0);
});

test('Express app keeps public routes reachable and rejects spoofed or forged requests on protected routes', async () => {
  const forgedToken = buildToken({ sub: 'user_victim' }, attackerPrivateKey);
  const protectedEndpoints = ['/api/subscriptions', '/api/analytics/overview', '/api/alerts/rules'];

  const logs = await captureLogs(() =>
    withServer((baseUrl) =>
      withEnv({ ...baseEnv, CLIENT_URL: undefined }, async () => {
        // Public healthcheck
        const healthRes = await fetch(`${baseUrl}/`);
        assert.equal(healthRes.status, 200);
        assert.equal(await healthRes.text(), 'SubSentry API running');

        // OAuth callback without params reaches its handler, which redirects
        const callbackRes = await fetch(`${baseUrl}/api/gmail/callback`, { redirect: 'manual' });
        assert.equal(callbackRes.status, 302);
        assert.equal(
          callbackRes.headers.get('location'),
          'http://localhost:3000/settings?gmail=error&message=missing_params'
        );

        for (const endpoint of protectedEndpoints) {
          const spoofedRes = await fetch(`${baseUrl}${endpoint}`, {
            headers: { 'x-user-id': 'user_victim' },
          });
          assert.equal(spoofedRes.status, 401, `${endpoint} should reject x-user-id`);

          const forgedRes = await fetch(`${baseUrl}${endpoint}`, {
            headers: {
              authorization: `Bearer ${forgedToken}`,
              'x-user-id': 'user_victim',
            },
          });
          assert.equal(forgedRes.status, 401, `${endpoint} should reject a forged JWT`);
        }
      })
    )
  );

  assert.equal(logs.filter((entry) => entry.level === 'warn').length, protectedEndpoints.length);
});

test('a valid Clerk token reaches a protected handler over HTTP', async () => {
  const validToken = buildToken({ sub: 'user_alice' });

  await withServer((baseUrl) =>
    withEnv(baseEnv, async () => {
      // /api/gmail/parse with an email list answers without touching the database
      const parse = (authorization) =>
        fetch(`${baseUrl}/api/gmail/parse`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(authorization ? { authorization } : {}),
          },
          body: JSON.stringify({ emails: [] }),
        });

      const anonymousRes = await parse();
      assert.equal(anonymousRes.status, 401);

      const authenticatedRes = await parse(`Bearer ${validToken}`);
      assert.equal(authenticatedRes.status, 200);
      assert.deepEqual(await authenticatedRes.json(), {
        success: true,
        parsed: [],
        grouped: null,
        count: 0,
      });
    })
  );
});

test('a valid token only reaches the data of its own subject on every protected router', async () => {
  const bobsSubscription = '64b0000000000000000000b0b';
  // Valid for the create endpoint; the owner in the body is deliberately someone else
  const subscriptionBody = (userId) => ({
    name: 'Streaming service',
    amount: 9.99,
    billingCycle: 'monthly',
    renewalDate: '2027-01-01',
    userId,
  });
  const requests = [
    ['GET', '/api/subscriptions', 200],
    ['POST', '/api/subscriptions', 201],
    ['PUT', `/api/subscriptions/${bobsSubscription}`, 404],
    ['DELETE', `/api/subscriptions/${bobsSubscription}`, 404],
    ['GET', '/api/analytics/overview', 200],
    ['GET', '/api/alerts/rules', 200],
    ['POST', '/api/alerts/rules', 200],
    ['GET', '/api/alerts/upcoming', 200],
  ];

  for (const subject of ['user_alice', 'user_bob']) {
    const token = buildToken({ sub: subject });
    const queries = await withEmptyDatabase(() =>
      withServer((baseUrl) =>
        withEnv(baseEnv, async () => {
          for (const [method, path, expectedStatus] of requests) {
            const response = await fetch(`${baseUrl}${path}`, {
              method,
              headers: {
                authorization: `Bearer ${token}`,
                'x-user-id': 'user_mallory',
                'content-type': 'application/json',
              },
              ...(method === 'GET' ? {} : { body: JSON.stringify(subscriptionBody('user_mallory')) }),
            });

            assert.equal(response.status, expectedStatus, `${method} ${path}`);

            if (method === 'POST' && path === '/api/subscriptions') {
              // The owner is the verified subject, not the one in the body or header
              const { subscription } = await response.json();
              assert.equal(subscription.userId, subject);
            }
          }
        })
      )
    );

    // Every query the handlers made was scoped to the verified subject
    assert.ok(queries.length > 0);
    for (const { model, method, filter } of queries) {
      // Aggregations carry the owner in their first $match stage
      const userId = Array.isArray(filter) ? filter[0].$match.userId : filter.userId;
      assert.equal(userId, subject, `${model}.${method}`);
    }

    // Naming another user's subscription does not reach it
    for (const method of ['findOne', 'findOneAndDelete']) {
      const { filter } = queries.find((query) => query.model === 'Subscription' && query.method === method);
      assert.deepEqual({ ...filter }, { _id: bobsSubscription, userId: subject }, method);
    }
  }
});
