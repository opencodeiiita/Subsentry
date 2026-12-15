import request from 'supertest';
import http from 'http';
import { SignJWT, exportJWK, exportSPKI, generateKeyPair } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import app from '../src/app.js';
import { Subscription } from '../src/models/Subscription.js';
import { AlertRule } from '../src/models/AlertRule.js';

const ISSUER = 'https://clerk.subsentry.test';
const saved = {};
let signingKey;
let otherKey;
let publicKey;

const sign = (claims = {}, { key = signingKey, sub = 'user_alice', exp = '5m' } = {}) => {
  const jwt = new SignJWT(claims).setProtectedHeader({ alg: 'RS256' }).setIssuedAt();
  if (sub) jwt.setSubject(sub);
  if (!('iss' in claims)) jwt.setIssuer(ISSUER);
  if (exp) jwt.setExpirationTime(exp);
  return jwt.sign(key);
};

// Returns the filter the subscription list query was run with.
const mockSubscriptionFind = () => {
  const chain = { sort: () => chain, select: () => Promise.resolve([]) };
  return vi.spyOn(Subscription, 'find').mockReturnValue(chain);
};

beforeAll(async () => {
  for (const name of ['CLERK_ISSUER', 'CLERK_JWT_KEY', 'CLERK_AUTHORIZED_PARTIES']) saved[name] = process.env[name];

  const pair = await generateKeyPair('RS256');
  signingKey = pair.privateKey;
  publicKey = pair.publicKey;
  otherKey = (await generateKeyPair('RS256')).privateKey;

  process.env.CLERK_ISSUER = ISSUER;
  process.env.CLERK_JWT_KEY = await exportSPKI(pair.publicKey);
  delete process.env.CLERK_AUTHORIZED_PARTIES;
});

afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe('Bearer token verification', () => {
  it('accepts a valid token and scopes the query to its subject', async () => {
    const find = mockSubscriptionFind();
    const res = await request(app)
      .get('/api/subscriptions')
      .set('Authorization', `Bearer ${await sign()}`);

    expect(res.status).toBe(200);
    expect(find).toHaveBeenCalledWith({ userId: 'user_alice' });
  });

  it('rejects a token signed with a different key (forged signature)', async () => {
    const find = mockSubscriptionFind();
    const res = await request(app)
      .get('/api/subscriptions')
      .set('Authorization', `Bearer ${await sign({}, { key: otherKey })}`);

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ message: 'Unauthorized' });
    expect(find).not.toHaveBeenCalled();
  });

  it('rejects an expired token beyond the clock tolerance', async () => {
    const expiredAt = Math.floor(Date.now() / 1000) - 60;
    const res = await request(app)
      .get('/api/subscriptions')
      .set('Authorization', `Bearer ${await sign({}, { exp: expiredAt })}`);

    expect(res.status).toBe(401);
  });

  it('accepts a token that expired within the 5 second tolerance', async () => {
    mockSubscriptionFind();
    const justExpired = Math.floor(Date.now() / 1000) - 2;
    const res = await request(app)
      .get('/api/subscriptions')
      .set('Authorization', `Bearer ${await sign({}, { exp: justExpired })}`);

    expect(res.status).toBe(200);
  });

  it('rejects a token that is not valid yet (nbf in the future)', async () => {
    const notBefore = Math.floor(Date.now() / 1000) + 120;
    const res = await request(app)
      .get('/api/subscriptions')
      .set('Authorization', `Bearer ${await sign({ nbf: notBefore })}`);

    expect(res.status).toBe(401);
  });

  it('rejects a token from another issuer', async () => {
    const res = await request(app)
      .get('/api/subscriptions')
      .set('Authorization', `Bearer ${await sign({ iss: 'https://evil.example' })}`);

    expect(res.status).toBe(401);
  });

  it('rejects an unsigned token that only base64-encodes a subject', async () => {
    const payload = Buffer.from(JSON.stringify({ sub: 'user_alice', iss: ISSUER })).toString('base64url');
    const res = await request(app)
      .get('/api/subscriptions')
      .set('Authorization', `Bearer header.${payload}.sig`);

    expect(res.status).toBe(401);
  });

  it('rejects malformed and missing tokens', async () => {
    const malformed = await request(app).get('/api/subscriptions').set('Authorization', 'Bearer not-a-jwt');
    const missing = await request(app).get('/api/subscriptions');

    expect(malformed.status).toBe(401);
    expect(missing.status).toBe(401);
  });

  it('rejects a token without a subject', async () => {
    const res = await request(app)
      .get('/api/subscriptions')
      .set('Authorization', `Bearer ${await sign({}, { sub: null })}`);

    expect(res.status).toBe(401);
  });

  it('checks azp against CLERK_AUTHORIZED_PARTIES when set', async () => {
    mockSubscriptionFind();
    process.env.CLERK_AUTHORIZED_PARTIES = 'http://localhost:3000';
    try {
      const allowed = await request(app)
        .get('/api/subscriptions')
        .set('Authorization', `Bearer ${await sign({ azp: 'http://localhost:3000' })}`);
      const blocked = await request(app)
        .get('/api/subscriptions')
        .set('Authorization', `Bearer ${await sign({ azp: 'https://evil.example' })}`);

      expect(allowed.status).toBe(200);
      expect(blocked.status).toBe(401);
    } finally {
      delete process.env.CLERK_AUTHORIZED_PARTIES;
    }
  });
});

describe('JWKS verification (no CLERK_JWT_KEY)', () => {
  it('fetches keys from CLERK_ISSUER/.well-known/jwks.json and verifies against them', async () => {
    const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' };
    const server = http.createServer((req, res) => {
      if (req.url === '/.well-known/jwks.json') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ keys: [jwk] }));
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const issuer = `http://127.0.0.1:${server.address().port}`;

    const pem = process.env.CLERK_JWT_KEY;
    delete process.env.CLERK_JWT_KEY;
    process.env.CLERK_ISSUER = issuer;
    try {
      const find = mockSubscriptionFind();
      const token = await new SignJWT({})
        .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
        .setSubject('user_alice')
        .setIssuer(issuer)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(signingKey);
      const forged = await new SignJWT({})
        .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
        .setSubject('user_alice')
        .setIssuer(issuer)
        .setExpirationTime('5m')
        .sign(otherKey);

      const ok = await request(app).get('/api/subscriptions').set('Authorization', `Bearer ${token}`);
      const bad = await request(app).get('/api/subscriptions').set('Authorization', `Bearer ${forged}`);

      expect(ok.status).toBe(200);
      expect(find).toHaveBeenCalledWith({ userId: 'user_alice' });
      expect(bad.status).toBe(401);
    } finally {
      process.env.CLERK_JWT_KEY = pem;
      process.env.CLERK_ISSUER = ISSUER;
      server.close();
    }
  });

  it('rejects every token when CLERK_ISSUER is not set', async () => {
    delete process.env.CLERK_ISSUER;
    try {
      const res = await request(app).get('/api/subscriptions').set('Authorization', `Bearer ${await sign()}`);
      expect(res.status).toBe(401);
    } finally {
      process.env.CLERK_ISSUER = ISSUER;
    }
  });
});

describe('x-user-id spoofing', () => {
  it('ignores x-user-id on its own', async () => {
    const res = await request(app).get('/api/subscriptions').set('x-user-id', 'user_alice');

    expect(res.status).toBe(401);
  });

  it('rejects an invalid Bearer token even with a valid-looking x-user-id', async () => {
    const res = await request(app)
      .get('/api/subscriptions')
      .set('Authorization', 'Bearer forged.token.value')
      .set('x-user-id', 'user_alice');

    expect(res.status).toBe(401);
  });

  it('uses the token subject, not x-user-id, when both are sent', async () => {
    const find = mockSubscriptionFind();
    await request(app)
      .get('/api/subscriptions')
      .set('Authorization', `Bearer ${await sign({}, { sub: 'user_alice' })}`)
      .set('x-user-id', 'user_bob');

    expect(find).toHaveBeenCalledWith({ userId: 'user_alice' });
  });
});

describe('one user cannot read another user\'s data', () => {
  it('analytics are aggregated for the token subject only', async () => {
    const aggregate = vi.spyOn(Subscription, 'aggregate').mockResolvedValue([]);
    const chain = { sort: () => chain, limit: () => chain, select: () => chain, lean: () => Promise.resolve([]) };
    chain.then = (resolve) => resolve([]);
    vi.spyOn(Subscription, 'find').mockReturnValue(chain);

    await request(app)
      .get('/api/analytics/overview')
      .set('Authorization', `Bearer ${await sign({}, { sub: 'user_alice' })}`)
      .set('x-user-id', 'user_bob');

    const matchedUsers = aggregate.mock.calls.map(([pipeline]) => pipeline[0].$match.userId);
    expect(matchedUsers.length).toBeGreaterThan(0);
    expect(new Set(matchedUsers)).toEqual(new Set(['user_alice']));
  });

  it('alert rules are read for the token subject only', async () => {
    const findOne = vi.spyOn(AlertRule, 'findOne').mockResolvedValue(null);

    const res = await request(app)
      .get('/api/alerts/rules')
      .set('Authorization', `Bearer ${await sign({}, { sub: 'user_alice' })}`)
      .set('x-user-id', 'user_bob');

    expect(res.status).toBe(200);
    expect(findOne).toHaveBeenCalledWith({ userId: 'user_alice' });
  });

  it("a user cannot update another user's subscription", async () => {
    const findOne = vi.spyOn(Subscription, 'findOne').mockResolvedValue(null);

    const res = await request(app)
      .put('/api/subscriptions/sub_owned_by_bob')
      .set('Authorization', `Bearer ${await sign({}, { sub: 'user_alice' })}`)
      .set('x-user-id', 'user_bob')
      .send({ amount: 1 });

    expect(res.status).toBe(404);
    expect(findOne).toHaveBeenCalledWith({ _id: 'sub_owned_by_bob', userId: 'user_alice' });
  });

  it("a user cannot delete another user's subscription", async () => {
    const findOneAndDelete = vi.spyOn(Subscription, 'findOneAndDelete').mockResolvedValue(null);

    const res = await request(app)
      .delete('/api/subscriptions/sub_owned_by_bob')
      .set('Authorization', `Bearer ${await sign({}, { sub: 'user_alice' })}`)
      .set('x-user-id', 'user_bob');

    expect(res.status).toBe(404);
    expect(findOneAndDelete).toHaveBeenCalledWith({ _id: 'sub_owned_by_bob', userId: 'user_alice' });
  });

  it('Gmail endpoints ignore x-user-id', async () => {
    const res = await request(app).get('/api/gmail/status').set('x-user-id', 'user_bob');
    expect(res.status).toBe(401);
  });

  it('analytics and alerts return 401 without a valid token', async () => {
    const analytics = await request(app).get('/api/analytics/overview').set('x-user-id', 'user_bob');
    const alerts = await request(app).get('/api/alerts/rules').set('x-user-id', 'user_bob');

    expect(analytics.status).toBe(401);
    expect(alerts.status).toBe(401);
    expect(alerts.body).toEqual({ message: 'Unauthorized' });
  });
});

describe('public routes', () => {
  it('GET / still works without a token', async () => {
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
  });

  it('the Gmail OAuth callback is not blocked by the auth middleware', async () => {
    const res = await request(app).get('/api/gmail/callback');
    expect(res.status).not.toBe(401);
  });
});
