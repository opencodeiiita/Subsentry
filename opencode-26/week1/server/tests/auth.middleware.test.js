import { generateKeyPairSync, createSign } from 'crypto';
import request from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../src/app.js';
import { AlertRule } from '../src/models/AlertRule.js';
import { Subscription } from '../src/models/Subscription.js';

const base64Url = (input) =>
  Buffer.from(typeof input === 'string' ? input : JSON.stringify(input)).toString('base64url');

const signRs256Jwt = (payload, privateKey, headerOverrides = {}) => {
  const header = { alg: 'RS256', typ: 'JWT', ...headerOverrides };
  const signingInput = `${base64Url(header)}.${base64Url(payload)}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(privateKey, 'base64url');
  return `${signingInput}.${signature}`;
};

describe('Clerk JWT verification middleware (#401)', () => {
  let validPrivateKey;
  let validPublicKey;
  let roguePrivateKey;
  const originalEnv = { ...process.env };

  beforeAll(() => {
    const validPair = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    validPrivateKey = validPair.privateKey;
    validPublicKey = validPair.publicKey;

    const roguePair = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    roguePrivateKey = roguePair.privateKey;
  });

  beforeEach(() => {
    process.env.CLERK_JWT_KEY = validPublicKey;
    delete process.env.CLERK_SECRET_KEY;
    delete process.env.CLERK_AUTHORIZED_PARTIES;
    delete process.env.CLERK_JWT_ISSUER;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  it('rejects unauthenticated requests across protected subscription, analytics, and alert routes', async () => {
    for (const path of ['/api/subscriptions', '/api/analytics/overview', '/api/alerts/rules']) {
      const res = await request(app).get(path);
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ message: 'Unauthorized' });
    }
  });

  it('ignores x-user-id header even when combined with an invalid Bearer token', async () => {
    const spoofOnly = await request(app)
      .get('/api/subscriptions')
      .set('x-user-id', 'victim_user');
    expect(spoofOnly.status).toBe(401);

    const forged = signRs256Jwt(
      { sub: 'victim_user', exp: Math.floor(Date.now() / 1000) + 300 },
      roguePrivateKey
    );
    const combo = await request(app)
      .get('/api/alerts/rules')
      .set('Authorization', `Bearer ${forged}`)
      .set('x-user-id', 'victim_user');
    expect(combo.status).toBe(401);
    expect(combo.body).toEqual({ message: 'Unauthorized' });
  });

  it('rejects malformed, tampered, and expired JWTs', async () => {
    const now = Math.floor(Date.now() / 1000);

    const malformedRes = await request(app)
      .get('/api/subscriptions')
      .set('Authorization', 'Bearer not-a-jwt');
    expect(malformedRes.status).toBe(401);

    const validToken = signRs256Jwt({ sub: 'user_a', iat: now - 10, exp: now + 300 }, validPrivateKey);
    const [h, , s] = validToken.split('.');
    const tamperedPayload = base64Url({ sub: 'user_admin', iat: now - 10, exp: now + 300 });
    const tamperedRes = await request(app)
      .get('/api/subscriptions')
      .set('Authorization', `Bearer ${h}.${tamperedPayload}.${s}`);
    expect(tamperedRes.status).toBe(401);

    const expiredToken = signRs256Jwt(
      { sub: 'user_a', iat: now - 120, exp: now - 30 },
      validPrivateKey
    );
    const expiredRes = await request(app)
      .get('/api/analytics/overview')
      .set('Authorization', `Bearer ${expiredToken}`);
    expect(expiredRes.status).toBe(401);

    const notBeforeToken = signRs256Jwt(
      { sub: 'user_a', nbf: now + 60, exp: now + 300 },
      validPrivateKey
    );
    const nbfRes = await request(app)
      .get('/api/alerts/rules')
      .set('Authorization', `Bearer ${notBeforeToken}`);
    expect(nbfRes.status).toBe(401);

    process.env.CLERK_JWT_ISSUER = 'https://clerk.example.com';
    const wrongIssuerToken = signRs256Jwt(
      { sub: 'user_a', iss: 'https://evil.example.com', iat: now - 5, exp: now + 300 },
      validPrivateKey
    );
    const wrongIssRes = await request(app)
      .get('/api/subscriptions')
      .set('Authorization', `Bearer ${wrongIssuerToken}`);
    expect(wrongIssRes.status).toBe(401);
  });

  it('allows valid tokens within clock skew tolerance and fails closed when keys are unset', async () => {
    const now = Math.floor(Date.now() / 1000);
    const skewToken = signRs256Jwt(
      { sub: 'user_skew', iat: now - 60, exp: now - 2 },
      validPrivateKey
    );

    vi.spyOn(AlertRule, 'findOne').mockResolvedValue(null);
    const okRes = await request(app)
      .get('/api/alerts/rules')
      .set('Authorization', `Bearer ${skewToken}`);
    expect(okRes.status).toBe(200);
    expect(AlertRule.findOne).toHaveBeenCalledWith({ userId: 'user_skew' });

    delete process.env.CLERK_JWT_KEY;
    const failClosed = await request(app)
      .get('/api/alerts/rules')
      .set('Authorization', `Bearer ${skewToken}`);
    expect(failClosed.status).toBe(401);
  });

  it('scopes subscriptions, analytics, and alerts strictly to the verified JWT sub (never x-user-id)', async () => {
    const now = Math.floor(Date.now() / 1000);
    const aliceToken = signRs256Jwt(
      { sub: 'user_alice', iat: now - 5, exp: now + 300, iss: 'https://clerk.example.com', azp: 'http://localhost:3000' },
      validPrivateKey
    );
    process.env.CLERK_AUTHORIZED_PARTIES = 'http://localhost:3000';
    process.env.CLERK_JWT_ISSUER = 'https://clerk.example.com';

    const sortSelectChain = {
      sort: vi.fn().mockReturnValue({
        select: vi.fn().mockResolvedValue([]),
      }),
      lean: vi.fn().mockResolvedValue([]),
    };
    vi.spyOn(Subscription, 'find').mockReturnValue(sortSelectChain);
    vi.spyOn(Subscription, 'findOneAndDelete').mockImplementation(async (query) => {
      return query.userId === 'user_bob' ? { _id: query._id, userId: 'user_bob' } : null;
    });
    vi.spyOn(Subscription, 'aggregate').mockResolvedValue([]);
    vi.spyOn(AlertRule, 'findOne').mockResolvedValue(null);

    const listRes = await request(app)
      .get('/api/subscriptions')
      .set('Authorization', `Bearer ${aliceToken}`)
      .set('x-user-id', 'user_bob');
    expect(listRes.status).toBe(200);
    expect(Subscription.find).toHaveBeenCalledWith({ userId: 'user_alice' });

    const delRes = await request(app)
      .delete('/api/subscriptions/sub_bob_1')
      .set('Authorization', `Bearer ${aliceToken}`)
      .set('x-user-id', 'user_bob');
    expect(delRes.status).toBe(404);
    expect(Subscription.findOneAndDelete).toHaveBeenCalledWith({
      _id: 'sub_bob_1',
      userId: 'user_alice',
    });

    const analyticsRes = await request(app)
      .get('/api/analytics/overview')
      .set('Authorization', `Bearer ${aliceToken}`)
      .set('x-user-id', 'user_bob');
    expect(analyticsRes.status).toBe(200);
    expect(Subscription.aggregate.mock.calls[0][0][0]).toEqual({
      $match: { userId: 'user_alice', status: { $ne: 'cancelled' } },
    });

    const alertsRes = await request(app)
      .get('/api/alerts/rules')
      .set('Authorization', `Bearer ${aliceToken}`)
      .set('x-user-id', 'user_bob');
    expect(alertsRes.status).toBe(200);
    expect(AlertRule.findOne).toHaveBeenCalledWith({ userId: 'user_alice' });
  });

  it('keeps public healthcheck and OAuth callback endpoints functional without JWTs', async () => {
    const health = await request(app).get('/');
    expect(health.status).toBe(200);

    const callback = await request(app).get('/api/gmail/callback?code=dummy&state=unknown');
    expect(callback.status).toBe(302);
  });
});
