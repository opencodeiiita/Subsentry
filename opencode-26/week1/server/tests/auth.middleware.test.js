import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';

/*
 * The database layer is replaced by small in-memory fakes, so these tests run
 * without MongoDB. Every query records the userId it filtered on, which lets us
 * prove that only the verified token subject is ever used.
 */
const db = vi.hoisted(() => ({
  subscriptions: [],
  alertRules: new Map(),
  queriedUserIds: [],
}));

vi.mock('../src/models/Subscription.js', () => {
  const ownedBy = (userId) => {
    db.queriedUserIds.push(userId);
    return db.subscriptions.filter((sub) => sub.userId === userId);
  };

  const chain = (docs) => {
    const query = {
      sort: () => query,
      select: () => query,
      lean: () => query,
      then: (resolve, reject) => Promise.resolve(docs).then(resolve, reject),
    };
    return query;
  };

  const Subscription = {
    find: (filter) => chain(ownedBy(filter.userId)),
    findOne: async (filter) =>
      ownedBy(filter.userId).find((sub) => sub._id === filter._id) || null,
    findOneAndDelete: async (filter) => {
      const doc = ownedBy(filter.userId).find((sub) => sub._id === filter._id);
      if (!doc) return null;
      db.subscriptions = db.subscriptions.filter((sub) => sub !== doc);
      return doc;
    },
    aggregate: async (pipeline) => {
      const docs = ownedBy(pipeline[0].$match.userId);
      const isStats = pipeline.some((stage) => stage.$group && stage.$group._id === null);
      if (!isStats) return [];
      const monthlySpend = docs.reduce((sum, sub) => sum + sub.amount, 0);
      return [{ monthlySpend, yearlySpend: monthlySpend * 12, activeCount: docs.length, trialCount: 0 }];
    },
  };

  return { Subscription };
});

vi.mock('../src/models/AlertRule.js', () => ({
  AlertRule: {
    findOne: async ({ userId }) => {
      db.queriedUserIds.push(userId);
      return db.alertRules.get(userId) || null;
    },
    findOneAndUpdate: async ({ userId }, update) => {
      db.queriedUserIds.push(userId);
      const rules = { userId, ...update.$set };
      db.alertRules.set(userId, rules);
      return rules;
    },
  },
}));

const ISSUER = 'https://subsentry-test.clerk.accounts.dev';
const ALICE = 'user_alice';
const BOB = 'user_bob';

let app;
let resetAuthConfig;
let signingKey;
let attackerKey;

const makeToken = async ({
  sub = ALICE,
  key = signingKey,
  issuer = ISSUER,
  azp = 'http://localhost:3000',
  exp = Math.floor(Date.now() / 1000) + 300,
  nbf = Math.floor(Date.now() / 1000) - 10,
} = {}) =>
  new SignJWT({ azp })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setSubject(sub)
    .setIssuer(issuer)
    .setIssuedAt()
    .setNotBefore(nbf)
    .setExpirationTime(exp)
    .sign(key);

const bearer = (token) => ({ Authorization: `Bearer ${token}` });

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  signingKey = pair.privateKey;
  attackerKey = (await generateKeyPair('RS256')).privateKey;

  process.env.CLERK_JWT_KEY = await exportSPKI(pair.publicKey);
  process.env.CLERK_ISSUER = ISSUER;
  process.env.CLERK_AUTHORIZED_PARTIES = 'http://localhost:3000';
  delete process.env.CLERK_SECRET_KEY;

  ({ default: app } = await import('../src/app.js'));
  ({ resetAuthConfig } = await import('../src/middleware/attachUser.js'));
  resetAuthConfig();
});

afterAll(() => {
  resetAuthConfig();
});

beforeEach(() => {
  db.subscriptions = [
    { _id: 'sub_alice_1', userId: ALICE, name: 'Netflix', amount: 10, billingCycle: 'monthly' },
    { _id: 'sub_alice_2', userId: ALICE, name: 'Spotify', amount: 5, billingCycle: 'monthly' },
    { _id: 'sub_bob_1', userId: BOB, name: 'Bob Secret Gym', amount: 999, billingCycle: 'monthly' },
  ];
  db.alertRules = new Map([[BOB, { userId: BOB, daysBefore: 21, channels: ['sms'], enabled: true }]]);
  db.queriedUserIds = [];
});

describe('public routes keep working', () => {
  it('GET / healthcheck needs no token', async () => {
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
  });

  it('GET / still works when a bad token is sent', async () => {
    const res = await request(app).get('/').set(bearer('not-a-jwt'));
    expect(res.status).toBe(200);
  });

  it('Gmail OAuth callback does not require a Bearer header', async () => {
    const res = await request(app).get('/api/gmail/callback');
    // Missing code/state is handled by the controller with a redirect, not a 401
    expect(res.status).toBe(302);
  });
});

describe('valid Clerk token', () => {
  it('authenticates as the token subject', async () => {
    const res = await request(app).get('/api/subscriptions').set(bearer(await makeToken()));
    expect(res.status).toBe(200);
    expect(res.body.data.map((sub) => sub._id)).toEqual(['sub_alice_1', 'sub_alice_2']);
    expect(db.queriedUserIds).toEqual([ALICE]);
  });

  it('accepts a token that expired within the clock skew tolerance', async () => {
    const token = await makeToken({ exp: Math.floor(Date.now() / 1000) - 2 });
    const res = await request(app).get('/api/subscriptions').set(bearer(token));
    expect(res.status).toBe(200);
  });
});

describe('rejected tokens return 401', () => {
  const expectUnauthorized = (res, reason) => {
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ message: 'Unauthorized' });
    expect(res.headers['www-authenticate']).toBe(
      reason ? `Bearer error="invalid_token", error_description="${reason}"` : 'Bearer'
    );
    expect(db.queriedUserIds).toEqual([]);
  };

  it('missing token', async () => {
    expectUnauthorized(await request(app).get('/api/subscriptions'));
  });

  it('forged signature (signed with a different private key)', async () => {
    const token = await makeToken({ key: attackerKey });
    expectUnauthorized(await request(app).get('/api/subscriptions').set(bearer(token)), 'invalid_token');
  });

  it('tampered payload (sub changed, original signature kept)', async () => {
    const [header, , signature] = (await makeToken()).split('.');
    const payload = Buffer.from(
      JSON.stringify({ sub: BOB, iss: ISSUER, exp: Math.floor(Date.now() / 1000) + 300 })
    ).toString('base64url');
    const token = `${header}.${payload}.${signature}`;
    expectUnauthorized(await request(app).get('/api/subscriptions').set(bearer(token)), 'invalid_token');
  });

  it('unsigned token (alg: none)', async () => {
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({ sub: BOB, iss: ISSUER, exp: Math.floor(Date.now() / 1000) + 300 })
    ).toString('base64url');
    const token = `${header}.${payload}.`;
    expectUnauthorized(await request(app).get('/api/subscriptions').set(bearer(token)), 'invalid_token');
  });

  it('expired token (beyond the clock skew tolerance)', async () => {
    const token = await makeToken({ exp: Math.floor(Date.now() / 1000) - 60 });
    expectUnauthorized(await request(app).get('/api/subscriptions').set(bearer(token)), 'token_expired');
  });

  it('token that is not valid yet (nbf in the future)', async () => {
    const token = await makeToken({ nbf: Math.floor(Date.now() / 1000) + 120 });
    expectUnauthorized(await request(app).get('/api/subscriptions').set(bearer(token)), 'invalid_token');
  });

  it('token from another issuer', async () => {
    const token = await makeToken({ issuer: 'https://evil.clerk.accounts.dev' });
    expectUnauthorized(await request(app).get('/api/subscriptions').set(bearer(token)), 'invalid_token');
  });

  it('token for an unauthorized party (azp)', async () => {
    const token = await makeToken({ azp: 'https://evil.example.com' });
    expectUnauthorized(await request(app).get('/api/subscriptions').set(bearer(token)), 'invalid_token');
  });

  it.each([
    ['random string', 'Bearer not-a-jwt'],
    ['three garbage segments', 'Bearer aaa.bbb.ccc'],
    ['empty Bearer', 'Bearer '],
    ['wrong scheme', 'Basic dXNlcjpwYXNz'],
    ['raw user id as token', `Bearer ${BOB}`],
  ])('malformed Authorization header: %s', async (_label, header) => {
    const res = await request(app).get('/api/subscriptions').set('Authorization', header);
    expectUnauthorized(res, 'invalid_token');
  });

  it('server without Clerk configuration rejects every token', async () => {
    const saved = process.env.CLERK_JWT_KEY;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    delete process.env.CLERK_JWT_KEY;
    resetAuthConfig();
    try {
      const res = await request(app).get('/api/subscriptions').set(bearer(await makeToken()));
      expectUnauthorized(res, 'auth_not_configured');
    } finally {
      process.env.CLERK_JWT_KEY = saved;
      resetAuthConfig();
      errorSpy.mockRestore();
    }
  });
});

describe('x-user-id header is ignored', () => {
  it('cannot authenticate on its own', async () => {
    const res = await request(app).get('/api/subscriptions').set('x-user-id', BOB);
    expect(res.status).toBe(401);
    expect(db.queriedUserIds).toEqual([]);
  });

  it('invalid Bearer + valid-looking x-user-id is rejected', async () => {
    const res = await request(app)
      .get('/api/subscriptions')
      .set('Authorization', 'Bearer forged.token.value')
      .set('x-user-id', BOB);
    expect(res.status).toBe(401);
    expect(db.queriedUserIds).toEqual([]);
  });

  it('cannot override the identity of a valid token', async () => {
    const res = await request(app)
      .get('/api/subscriptions')
      .set(bearer(await makeToken({ sub: ALICE })))
      .set('x-user-id', BOB);
    expect(res.status).toBe(200);
    expect(res.body.data.every((sub) => sub.userId === ALICE)).toBe(true);
    expect(db.queriedUserIds).toEqual([ALICE]);
  });
});

describe("one user cannot reach another user's data", () => {
  it('subscriptions list only contains your own subscriptions', async () => {
    const res = await request(app).get('/api/subscriptions').set(bearer(await makeToken({ sub: ALICE })));
    expect(res.status).toBe(200);
    expect(res.body.data.some((sub) => sub.userId === BOB)).toBe(false);
  });

  it("cannot update someone else's subscription", async () => {
    const res = await request(app)
      .put('/api/subscriptions/sub_bob_1')
      .set(bearer(await makeToken({ sub: ALICE })))
      .send({ amount: 1 });
    expect(res.status).toBe(404);
    expect(db.subscriptions.find((sub) => sub._id === 'sub_bob_1').amount).toBe(999);
  });

  it("cannot delete someone else's subscription", async () => {
    const res = await request(app)
      .delete('/api/subscriptions/sub_bob_1')
      .set(bearer(await makeToken({ sub: ALICE })));
    expect(res.status).toBe(404);
    expect(db.subscriptions.some((sub) => sub._id === 'sub_bob_1')).toBe(true);
  });

  it('analytics overview is computed from your own subscriptions only', async () => {
    const res = await request(app).get('/api/analytics/overview').set(bearer(await makeToken({ sub: ALICE })));
    expect(res.status).toBe(200);
    expect(res.body.overview.monthlySpend).toBe(15);
    expect(res.body.overview.activeCount).toBe(2);
    expect(new Set(db.queriedUserIds)).toEqual(new Set([ALICE]));
  });

  it("alert rules return your settings, not another user's", async () => {
    const res = await request(app).get('/api/alerts/rules').set(bearer(await makeToken({ sub: ALICE })));
    expect(res.status).toBe(200);
    expect(res.body.isDefault).toBe(true);
    expect(res.body.daysBefore).toBe(3);
  });

  it('updating alert rules only writes to your own record', async () => {
    const res = await request(app)
      .post('/api/alerts/rules')
      .set(bearer(await makeToken({ sub: ALICE })))
      .send({ daysBefore: 7 });
    expect(res.status).toBe(200);
    expect(db.alertRules.get(ALICE).daysBefore).toBe(7);
    expect(db.alertRules.get(BOB).daysBefore).toBe(21);
  });

  it('upcoming renewals only query your own subscriptions', async () => {
    const res = await request(app).get('/api/alerts/upcoming').set(bearer(await makeToken({ sub: ALICE })));
    expect(res.status).toBe(200);
    expect(res.body.subscriptions.every((sub) => sub.userId === ALICE)).toBe(true);
    expect(new Set(db.queriedUserIds)).toEqual(new Set([ALICE]));
  });

  it.each([
    ['get', '/api/analytics/overview'],
    ['get', '/api/alerts/rules'],
    ['post', '/api/alerts/rules'],
    ['get', '/api/alerts/upcoming'],
    ['get', '/api/gmail/status'],
  ])('%s %s returns 401 when the x-user-id header is the only identity', async (method, path) => {
    const res = await request(app)[method](path).set('x-user-id', BOB);
    expect(res.status).toBe(401);
    expect(db.queriedUserIds).toEqual([]);
  });
});
