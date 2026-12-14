import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { SignJWT, exportSPKI, generateKeyPair } from 'jose';
import app from '../src/app.js';
import { Subscription } from '../src/models/Subscription.js';
import { AlertRule } from '../src/models/AlertRule.js';

const ISSUER = 'https://test-app.clerk.accounts.dev';
const ORIGIN = 'http://localhost:3000';

// In-memory "database": two users with their own subscriptions and alert rules.
const SUBSCRIPTIONS = [
  { _id: 's1', userId: 'user_alice', name: 'Netflix', amount: 10, billingCycle: 'monthly', status: 'active' },
  { _id: 's2', userId: 'user_alice', name: 'Spotify', amount: 5, billingCycle: 'monthly', status: 'active' },
  { _id: 's3', userId: 'user_bob', name: 'Bob Gym', amount: 40, billingCycle: 'monthly', status: 'active' },
];
const ALERT_RULES = [
  { userId: 'user_alice', daysBefore: 5, channels: ['email'], enabled: true },
  { userId: 'user_bob', daysBefore: 9, channels: ['email'], enabled: true },
];

/** Minimal chainable stand-in for a Mongoose query. */
const fakeQuery = (rows) => {
  const q = {
    sort: () => q,
    select: () => q,
    lean: () => q,
    then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
  };
  return q;
};

let signingKey;
let attackerKey;

const sign = async ({
  sub = 'user_alice',
  key = signingKey,
  iss = ISSUER,
  azp = ORIGIN,
  exp = '5m',
  nbf,
  alg = 'RS256',
} = {}) => {
  const jwt = new SignJWT({ ...(azp ? { azp } : {}) })
    .setProtectedHeader({ alg })
    .setIssuedAt()
    .setExpirationTime(exp);
  if (sub) jwt.setSubject(sub);
  if (iss) jwt.setIssuer(iss);
  if (nbf !== undefined) jwt.setNotBefore(nbf);
  return jwt.sign(key);
};

const now = () => Math.floor(Date.now() / 1000);

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  signingKey = pair.privateKey;
  attackerKey = (await generateKeyPair('RS256')).privateKey;

  process.env.CLERK_JWT_KEY = await exportSPKI(pair.publicKey);
  process.env.CLERK_ISSUER = ISSUER;
  process.env.CLERK_AUTHORIZED_PARTIES = ORIGIN;
});

beforeEach(() => {
  vi.spyOn(Subscription, 'find').mockImplementation((filter) =>
    fakeQuery(SUBSCRIPTIONS.filter((s) => s.userId === filter.userId)),
  );
  vi.spyOn(Subscription, 'aggregate').mockImplementation(async () => []);
  vi.spyOn(AlertRule, 'findOne').mockImplementation(async (filter) =>
    ALERT_RULES.find((r) => r.userId === filter.userId) || null,
  );
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

const authed = (token) => ({ Authorization: `Bearer ${token}` });

describe('public routes keep working', () => {
  it('GET / needs no token', async () => {
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
  });

  it('GET / still works when an invalid Bearer token is sent', async () => {
    const res = await request(app).get('/').set(authed(await sign({ key: attackerKey })));
    expect(res.status).toBe(200);
  });

  it('Gmail OAuth callback is not blocked by auth (it relies on `state`)', async () => {
    const res = await request(app).get('/api/gmail/callback');
    expect(res.status).not.toBe(401);
  });
});

describe('valid Clerk tokens', () => {
  it('authenticates the user from the verified `sub` claim', async () => {
    const res = await request(app).get('/api/subscriptions').set(authed(await sign()));

    expect(res.status).toBe(200);
    expect(Subscription.find).toHaveBeenCalledWith({ userId: 'user_alice' });
    expect(res.body.data.map((s) => s.name)).toEqual(['Netflix', 'Spotify']);
  });

  it('tolerates a few seconds of clock skew on `nbf`', async () => {
    const token = await sign({ nbf: now() + 3 });
    const res = await request(app).get('/api/subscriptions').set(authed(token));
    expect(res.status).toBe(200);
  });
});

describe('rejected tokens', () => {
  const expect401 = async (headers) => {
    const res = await request(app).get('/api/subscriptions').set(headers);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ message: 'Unauthorized' });
    expect(res.headers['www-authenticate']).toMatch(/^Bearer/);
    expect(Subscription.find).not.toHaveBeenCalled();
    return res;
  };

  it('missing token on a protected route', async () => {
    await expect401({});
  });

  it('forged signature (signed with a different key)', async () => {
    await expect401(authed(await sign({ key: attackerKey })));
  });

  it('expired token', async () => {
    const res = await expect401(authed(await sign({ exp: now() - 60 })));
    expect(res.headers['www-authenticate']).toMatch(/invalid_token.*expired/i);
  });

  it('expired beyond the clock-skew tolerance', async () => {
    await expect401(authed(await sign({ exp: now() - 10 })));
  });

  it('token not yet valid (`nbf` well in the future)', async () => {
    await expect401(authed(await sign({ nbf: now() + 120 })));
  });

  it('wrong issuer', async () => {
    await expect401(authed(await sign({ iss: 'https://evil.example.com' })));
  });

  it('missing issuer', async () => {
    await expect401(authed(await sign({ iss: null })));
  });

  it('unauthorized party (`azp`)', async () => {
    await expect401(authed(await sign({ azp: 'https://evil.example.com' })));
  });

  it('token without a subject', async () => {
    await expect401(authed(await sign({ sub: null })));
  });

  it('unsigned "alg: none" token', async () => {
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(
      JSON.stringify({ sub: 'user_bob', iss: ISSUER, azp: ORIGIN, exp: now() + 300 }),
    ).toString('base64url');
    await expect401(authed(`${header}.${body}.`));
  });

  it('HS256 token signed with a guessable secret', async () => {
    const token = await sign({ alg: 'HS256', key: new TextEncoder().encode('secret') });
    await expect401(authed(token));
  });

  it('decoded-but-unverified payload is no longer trusted', async () => {
    // Old behaviour: base64-decode the payload and trust `sub`, or even use the raw token as the id.
    const fake = ['eyJhbGciOiJSUzI1NiJ9', Buffer.from(JSON.stringify({ sub: 'user_bob' })).toString('base64url'), 'sig'].join('.');
    await expect401(authed(fake));
  });

  it('malformed Authorization headers', async () => {
    await expect401({ Authorization: 'Bearer' });
    await expect401({ Authorization: 'Basic dXNlcjpwYXNz' });
    await expect401({ Authorization: 'Bearer not-a-jwt' });
  });
});

describe('x-user-id spoofing', () => {
  it('x-user-id alone cannot authenticate', async () => {
    const res = await request(app).get('/api/subscriptions').set('x-user-id', 'user_bob');
    expect(res.status).toBe(401);
    expect(Subscription.find).not.toHaveBeenCalled();
  });

  it('invalid Bearer token plus a valid-looking x-user-id is rejected', async () => {
    const res = await request(app)
      .get('/api/subscriptions')
      .set(authed(await sign({ key: attackerKey })))
      .set('x-user-id', 'user_alice');
    expect(res.status).toBe(401);
  });

  it('a valid token for Alice plus x-user-id: user_bob still only sees Alice', async () => {
    const res = await request(app)
      .get('/api/subscriptions')
      .set(authed(await sign({ sub: 'user_alice' })))
      .set('x-user-id', 'user_bob');

    expect(res.status).toBe(200);
    expect(Subscription.find).toHaveBeenCalledWith({ userId: 'user_alice' });
    expect(res.body.data.every((s) => s.userId === 'user_alice')).toBe(true);
  });
});

describe('one user cannot read another user’s data', () => {
  it('subscriptions', async () => {
    const res = await request(app).get('/api/subscriptions').set(authed(await sign({ sub: 'user_bob' })));
    expect(res.status).toBe(200);
    expect(res.body.data.map((s) => s.name)).toEqual(['Bob Gym']);
  });

  it('analytics: aggregations are scoped to the token’s user', async () => {
    const res = await request(app).get('/api/analytics/overview').set(authed(await sign({ sub: 'user_bob' })));
    expect(res.status).toBe(200);

    for (const [pipeline] of Subscription.aggregate.mock.calls) {
      expect(pipeline[0].$match.userId).toBe('user_bob');
    }
    expect(Subscription.find.mock.calls[0][0].userId).toBe('user_bob');
  });

  it('analytics without a token returns 401 (previously a 500 crash)', async () => {
    const res = await request(app).get('/api/analytics/overview');
    expect(res.status).toBe(401);
    expect(Subscription.aggregate).not.toHaveBeenCalled();
  });

  it('alert rules', async () => {
    const res = await request(app).get('/api/alerts/rules').set(authed(await sign({ sub: 'user_bob' })));
    expect(res.status).toBe(200);
    expect(AlertRule.findOne).toHaveBeenCalledWith({ userId: 'user_bob' });
    expect(res.body.daysBefore).toBe(9);
  });

  it('upcoming alerts are scoped to the token’s user', async () => {
    const res = await request(app).get('/api/alerts/upcoming').set(authed(await sign({ sub: 'user_alice' })));
    expect(res.status).toBe(200);
    expect(Subscription.find.mock.calls[0][0].userId).toBe('user_alice');
  });

  it('alerts without a token return 401 (previously a 500 crash)', async () => {
    const res = await request(app).get('/api/alerts/rules').set('x-user-id', 'user_alice');
    expect(res.status).toBe(401);
    expect(AlertRule.findOne).not.toHaveBeenCalled();
  });
});
