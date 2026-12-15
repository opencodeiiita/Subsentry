import crypto from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../src/app.js';
import { AlertRule } from '../src/models/AlertRule.js';
import { Subscription } from '../src/models/Subscription.js';

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const { privateKey: otherPrivateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const CLERK_SESSION_CATEGORY = 'cl_B7d4PD111AAA';

function toBase64Url(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function signClerkJwt(payloadOverrides = {}, { key = privateKey, headerOverrides = {} } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = {
    alg: 'RS256',
    typ: 'JWT',
    cat: CLERK_SESSION_CATEGORY,
    ...headerOverrides,
  };
  const payload = {
    sub: 'user_alice',
    sid: 'sess_test_001',
    iss: 'https://test.clerk.accounts.dev',
    azp: 'http://localhost:3000',
    iat: now - 5,
    nbf: now - 5,
    exp: now + 300,
    ...payloadOverrides,
  };
  const signingInput = `${toBase64Url(header)}.${toBase64Url(payload)}`;
  const signature = crypto
    .sign('RSA-SHA256', Buffer.from(signingInput), key)
    .toString('base64url');
  return `${signingInput}.${signature}`;
}

describe('Clerk JWT authentication middleware and route protection (#401)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.CLERK_JWT_KEY = PUBLIC_PEM;
    process.env.CLERK_ISSUER = 'https://test.clerk.accounts.dev';
    process.env.CLERK_AUTHORIZED_PARTIES = 'http://localhost:3000';
    process.env.CLERK_CLOCK_SKEW_MS = '5000';
    delete process.env.CLERK_SECRET_KEY;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it('rejects x-user-id spoofing across all protected route families', async () => {
    const protectedRequests = [
      request(app).get('/api/subscriptions'),
      request(app).get('/api/analytics/overview'),
      request(app).get('/api/alerts/rules'),
      request(app).post('/api/alerts/rules').send({ daysBefore: 5 }),
      request(app).get('/api/alerts/upcoming'),
      request(app).get('/api/gmail/auth'),
      request(app).get('/api/gmail/status'),
      request(app).post('/api/gmail/disconnect'),
    ];

    for (const reqPromise of protectedRequests) {
      const res = await reqPromise.set('x-user-id', 'victim_user_id');
      expect(res.status).toBe(401);
      expect(res.body.message).toBe('Unauthorized');
    }
  });

  it('rejects raw Bearer token strings, non-Bearer auth, and malformed JWTs', async () => {
    for (const headerVal of ['Bearer raw_user_id', 'Bearer not.a.valid.jwt.parts', 'Basic dXNlcjpwYXNz', 'Bearer    ']) {
      const res = await request(app)
        .get('/api/subscriptions')
        .set('Authorization', headerVal);
      expect(res.status).toBe(401);
      expect(res.body.message).toBe('Unauthorized');
    }
  });

  it('rejects invalid Bearer JWT EVEN WHEN valid-looking x-user-id header is also present', async () => {
    const wrongKeyJwt = signClerkJwt({}, { key: otherPrivateKey });

    const res1 = await request(app)
      .get('/api/subscriptions')
      .set('Authorization', `Bearer ${wrongKeyJwt}`)
      .set('x-user-id', 'user_victim');
    expect(res1.status).toBe(401);

    const res2 = await request(app)
      .get('/api/alerts/rules')
      .set('Authorization', 'Bearer malformed.token.value')
      .set('x-user-id', 'user_victim');
    expect(res2.status).toBe(401);
  });

  it('rejects tampered JWT payloads, unsigned alg=none tokens, expired tokens, future nbf, wrong iss, and wrong azp', async () => {
    const valid = signClerkJwt({ sub: 'user_alice' });
    const [hdr, , sig] = valid.split('.');
    const tampered = `${hdr}.${toBase64Url({ sub: 'user_admin', exp: Math.floor(Date.now() / 1000) + 600 })}.${sig}`;

    const algNone = `${toBase64Url({ alg: 'none', typ: 'JWT', cat: CLERK_SESSION_CATEGORY })}.${toBase64Url({ sub: 'user_alice' })}.`;

    const now = Math.floor(Date.now() / 1000);
    const expired = signClerkJwt({ exp: now - 30, nbf: now - 120, iat: now - 120 });
    const futureNbf = signClerkJwt({ nbf: now + 60 });
    const wrongIssuer = signClerkJwt({ iss: 'https://evil.example.com' });
    const wrongAzp = signClerkJwt({ azp: 'https://evil.example.com' });

    for (const badToken of [tampered, algNone, expired, futureNbf, wrongIssuer, wrongAzp]) {
      const res = await request(app)
        .get('/api/subscriptions')
        .set('Authorization', `Bearer ${badToken}`);
      expect(res.status).toBe(401);
    }
  });

  it('handles slight clock skew within tolerance while rejecting expired tokens beyond tolerance', async () => {
    vi.spyOn(Subscription, 'find').mockReturnValue({
      sort: () => ({ select: async () => [] }),
    });

    const now = Math.floor(Date.now() / 1000);
    const slightlyExpired = signClerkJwt({ exp: now - 2, nbf: now - 60, iat: now - 60 });
    const resOk = await request(app)
      .get('/api/subscriptions')
      .set('Authorization', `Bearer ${slightlyExpired}`);
    expect(resOk.status).toBe(200);

    const pastSkew = signClerkJwt({ exp: now - 15, nbf: now - 60, iat: now - 60 });
    const resExpired = await request(app)
      .get('/api/subscriptions')
      .set('Authorization', `Bearer ${pastSkew}`);
    expect(resExpired.status).toBe(401);
  });

  it('fails closed when neither CLERK_JWT_KEY nor CLERK_SECRET_KEY is configured', async () => {
    delete process.env.CLERK_JWT_KEY;
    delete process.env.CLERK_SECRET_KEY;

    const valid = signClerkJwt({ sub: 'user_alice' });
    const res = await request(app)
      .get('/api/subscriptions')
      .set('Authorization', `Bearer ${valid}`);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('auth_not_configured');
  });

  it('keeps public healthcheck (GET /) and OAuth callback (GET /api/gmail/callback) accessible without JWT', async () => {
    const health = await request(app).get('/');
    expect(health.status).toBe(200);

    const callback = await request(app).get('/api/gmail/callback?code=abc&state=unknown_state');
    expect(callback.status).toBe(302);
    expect(callback.headers.location).toContain('/settings?gmail=error');
  });

  it('enforces cross-user isolation using verified sub claim even if x-user-id targets another user', async () => {
    const aliceToken = signClerkJwt({ sub: 'user_alice' });

    const findSubSpy = vi.spyOn(Subscription, 'find').mockImplementation((query) => ({
      sort: () => ({
        select: async () =>
          query.userId === 'user_alice'
            ? [{ _id: 'sub_a1', userId: 'user_alice', name: 'Netflix', amount: 15, billingCycle: 'monthly', status: 'active' }]
            : [{ _id: 'sub_b1', userId: 'user_bob', name: 'AWS', amount: 99, billingCycle: 'monthly', status: 'active' }],
      }),
    }));

    const findOneSpy = vi.spyOn(Subscription, 'findOne').mockImplementation(async (query) => {
      if (query._id === 'sub_bob_secret' && query.userId === 'user_bob') {
        return { _id: 'sub_bob_secret', userId: 'user_bob' };
      }
      return null;
    });

    const aggSpy = vi.spyOn(Subscription, 'aggregate').mockResolvedValue([]);
    const findAlertSpy = vi.spyOn(AlertRule, 'findOne').mockResolvedValue(null);

    // Alice tries to list subs while spoofing x-user-id=user_bob -> receives only user_alice data
    const listRes = await request(app)
      .get('/api/subscriptions')
      .set('Authorization', `Bearer ${aliceToken}`)
      .set('x-user-id', 'user_bob');
    expect(listRes.status).toBe(200);
    expect(findSubSpy).toHaveBeenCalledWith({ userId: 'user_alice' });
    expect(listRes.body.data).toHaveLength(1);
    expect(listRes.body.data[0].userId).toBe('user_alice');

    // Alice tries to update Bob's subscription ID while spoofing x-user-id=user_bob -> 404 (cannot reach user_bob)
    const updateRes = await request(app)
      .put('/api/subscriptions/sub_bob_secret')
      .set('Authorization', `Bearer ${aliceToken}`)
      .set('x-user-id', 'user_bob')
      .send({ name: 'Hijacked' });
    expect(updateRes.status).toBe(404);
    expect(findOneSpy).toHaveBeenCalledWith({ _id: 'sub_bob_secret', userId: 'user_alice' });

    // Alice queries analytics & alert rules -> queries strictly match user_alice
    vi.spyOn(Subscription, 'find').mockReturnValueOnce({
      lean: async () => [],
    });
    const analyticsRes = await request(app)
      .get('/api/analytics/overview')
      .set('Authorization', `Bearer ${aliceToken}`)
      .set('x-user-id', 'user_bob');
    expect(analyticsRes.status).toBe(200);
    expect(aggSpy).toHaveBeenCalled();
    expect(aggSpy.mock.calls[0][0][0]).toEqual({ $match: { userId: 'user_alice', status: { $ne: 'cancelled' } } });

    const alertRes = await request(app)
      .get('/api/alerts/rules')
      .set('Authorization', `Bearer ${aliceToken}`)
      .set('x-user-id', 'user_bob');
    expect(alertRes.status).toBe(200);
    expect(findAlertSpy).toHaveBeenCalledWith({ userId: 'user_alice' });
  });
});
