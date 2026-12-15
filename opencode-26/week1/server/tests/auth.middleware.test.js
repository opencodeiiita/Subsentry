import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../src/app.js';
import attachUser from '../src/middleware/attachUser.js';
import requireAuth from '../src/middleware/requireAuth.js';
import { Subscription } from '../src/models/Subscription.js';
import { AlertRule } from '../src/models/AlertRule.js';

const { publicKey: VALID_PUBLIC_KEY, privateKey: VALID_PRIVATE_KEY } = crypto.generateKeyPairSync(
  'rsa',
  {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  },
);

const { privateKey: ATTACKER_PRIVATE_KEY } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const DEFAULT_ISSUER = 'https://clerk.subsentry.test';
const DEFAULT_AZP = 'http://localhost:3000';

const base64UrlEncode = (value) =>
  Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

const signJwt = (
  payloadOverrides = {},
  {
    privateKey = VALID_PRIVATE_KEY,
    header = { alg: 'RS256', typ: 'JWT', kid: 'test-key-1', cat: 'cl_B7d4PD111AAA' },
  } = {},
) => {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    sub: 'user_alice',
    sid: 'sess_test_1',
    iss: DEFAULT_ISSUER,
    azp: DEFAULT_AZP,
    iat: now - 10,
    nbf: now - 10,
    exp: now + 300,
    ...payloadOverrides,
  };

  Object.keys(payload).forEach((key) => {
    if (payload[key] === undefined) {
      delete payload[key];
    }
  });

  const encodedHeader = base64UrlEncode(header);
  const encodedPayload = base64UrlEncode(payload);
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  if (header.alg === 'none') {
    return `${signingInput}.`;
  }

  const signature = crypto
    .createSign('RSA-SHA256')
    .update(signingInput)
    .end()
    .sign(privateKey)
    .toString('base64url');

  return `${signingInput}.${signature}`;
};

const runMiddleware = (req) =>
  new Promise((resolve) => {
    attachUser(req, {}, () => resolve(req));
  });

describe('Cryptographic Clerk JWT verification & x-user-id removal', () => {
  const originalEnv = { ...process.env };

  beforeAll(() => {
    process.env.CLERK_JWT_KEY = VALID_PUBLIC_KEY;
    process.env.CLERK_ISSUER = DEFAULT_ISSUER;
    process.env.CLERK_AUTHORIZED_PARTIES = DEFAULT_AZP;
    process.env.CLERK_CLOCK_SKEW_IN_MS = '5000';
    delete process.env.CLERK_SECRET_KEY;
  });

  beforeEach(() => {
    process.env.CLERK_JWT_KEY = VALID_PUBLIC_KEY;
    process.env.CLERK_ISSUER = DEFAULT_ISSUER;
    process.env.CLERK_AUTHORIZED_PARTIES = DEFAULT_AZP;
    process.env.CLERK_CLOCK_SKEW_IN_MS = '5000';
    vi.restoreAllMocks();
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe('attachUser & requireAuth unit checks', () => {
    it('populates req.user for a validly signed Clerk JWT', async () => {
      const token = signJwt({ sub: 'user_alice', sid: 'sess_alice' });
      const req = await runMiddleware({ headers: { authorization: `Bearer ${token}` } });

      expect(req.authError).toBeUndefined();
      expect(req.user).toEqual({
        id: 'user_alice',
        sessionId: 'sess_alice',
        issuer: DEFAULT_ISSUER,
      });
    });

    it('rejects a JWT signed with a different RSA private key (forged signature)', async () => {
      const forgedToken = signJwt({ sub: 'user_victim' }, { privateKey: ATTACKER_PRIVATE_KEY });
      const req = await runMiddleware({ headers: { authorization: `Bearer ${forgedToken}` } });

      expect(req.user).toBeUndefined();
      expect(req.authError).toBeDefined();
    });

    it('rejects a tampered payload with an intact original signature', async () => {
      const validToken = signJwt({ sub: 'user_alice' });
      const [headerPart, , sigPart] = validToken.split('.');
      const tamperedPayload = base64UrlEncode({
        sub: 'user_victim',
        iss: DEFAULT_ISSUER,
        azp: DEFAULT_AZP,
        exp: Math.floor(Date.now() / 1000) + 300,
      });

      const req = await runMiddleware({
        headers: { authorization: `Bearer ${headerPart}.${tamperedPayload}.${sigPart}` },
      });

      expect(req.user).toBeUndefined();
      expect(req.authError).toBeDefined();
    });

    it('rejects alg=none unsigned tokens', async () => {
      const unsignedToken = signJwt({ sub: 'user_victim' }, { header: { alg: 'none', typ: 'JWT' } });
      const req = await runMiddleware({ headers: { authorization: `Bearer ${unsignedToken}` } });

      expect(req.user).toBeUndefined();
      expect(req.authError).toBeDefined();
    });

    it('rejects malformed or non-JWT Bearer tokens (never falls back to raw token as userId)', async () => {
      const req = await runMiddleware({ headers: { authorization: 'Bearer not-a-jwt-token' } });

      expect(req.user).toBeUndefined();
      expect(req.authError).toBeDefined();
    });

    it('rejects expired tokens past clock skew tolerance', async () => {
      const now = Math.floor(Date.now() / 1000);
      const expiredToken = signJwt({ exp: now - 30, iat: now - 120, nbf: now - 120 });
      const req = await runMiddleware({ headers: { authorization: `Bearer ${expiredToken}` } });

      expect(req.user).toBeUndefined();
      expect(req.authError).toBeDefined();
    });

    it('handles clock skew tolerance cleanly (accepts slight skew, rejects beyond skew)', async () => {
      const now = Math.floor(Date.now() / 1000);
      const slightlyExpired = signJwt({ exp: now - 2, iat: now - 60, nbf: now - 60 });
      const validSkewReq = await runMiddleware({
        headers: { authorization: `Bearer ${slightlyExpired}` },
      });

      expect(validSkewReq.user?.id).toBe('user_alice');
      expect(validSkewReq.authError).toBeUndefined();

      const futureNbf = signJwt({ nbf: now + 60, exp: now + 300 });
      const futureNbfReq = await runMiddleware({
        headers: { authorization: `Bearer ${futureNbf}` },
      });

      expect(futureNbfReq.user).toBeUndefined();
      expect(futureNbfReq.authError).toBeDefined();
    });

    it('rejects tokens with an unexpected issuer (iss) or unauthorized party (azp)', async () => {
      const wrongIssuer = signJwt({ iss: 'https://evil.example.com' });
      const issuerReq = await runMiddleware({ headers: { authorization: `Bearer ${wrongIssuer}` } });
      expect(issuerReq.user).toBeUndefined();
      expect(issuerReq.authError).toBeDefined();

      const wrongAzp = signJwt({ azp: 'https://evil-frontend.example.com' });
      const azpReq = await runMiddleware({ headers: { authorization: `Bearer ${wrongAzp}` } });
      expect(azpReq.user).toBeUndefined();
      expect(azpReq.authError).toBeDefined();
    });

    it('completely ignores x-user-id header without a valid Bearer token', async () => {
      const req = await runMiddleware({ headers: { 'x-user-id': 'user_victim' } });

      expect(req.user).toBeUndefined();

      const res = {
        statusCode: 200,
        body: null,
        status(code) {
          this.statusCode = code;
          return this;
        },
        json(payload) {
          this.body = payload;
          return this;
        },
      };
      const next = vi.fn();

      requireAuth(req, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(401);
      expect(res.body).toEqual({ message: 'Unauthorized' });
    });
  });

  describe('HTTP route enforcement & edge cases', () => {
    it('rejects x-user-id spoofing on subscriptions, analytics, alerts, and gmail routes', async () => {
      const endpoints = [
        ['get', '/api/subscriptions'],
        ['get', '/api/analytics/overview'],
        ['get', '/api/alerts/rules'],
        ['post', '/api/alerts/rules'],
        ['get', '/api/alerts/upcoming'],
        ['get', '/api/gmail/status'],
      ];

      for (const [method, path] of endpoints) {
        const res = await request(app)[method](path).set('x-user-id', 'user_victim');
        expect(res.status).toBe(401);
      }
    });

    it('rejects requests carrying both an invalid Bearer token and a valid-looking x-user-id header', async () => {
      const forged = signJwt({ sub: 'user_victim' }, { privateKey: ATTACKER_PRIVATE_KEY });

      const res = await request(app)
        .get('/api/subscriptions')
        .set('Authorization', `Bearer ${forged}`)
        .set('x-user-id', 'user_victim');

      expect(res.status).toBe(401);
      expect(res.body).toEqual({ message: 'Unauthorized' });
    });

    it('keeps public healthcheck (GET /) and OAuth callback (GET /api/gmail/callback) functional', async () => {
      const healthRes = await request(app).get('/');
      expect(healthRes.status).toBe(200);
      expect(healthRes.text).toBe('SubSentry API running');

      const callbackRes = await request(app).get('/api/gmail/callback?error=access_denied');
      expect(callbackRes.status).toBe(302);
      expect(callbackRes.headers.location).toContain('/settings?gmail=denied');
    });
  });

  describe('Cross-user isolation (subscriptions, analytics, alerts)', () => {
    it('prevents User A from reading, updating, or deleting User B subscriptions even with x-user-id spoofing', async () => {
      const aliceToken = signJwt({ sub: 'user_alice' });
      const bobSub = {
        _id: '507f1f77bcf86cd799439011',
        userId: 'user_bob',
        name: 'Netflix',
        amount: 15.99,
        billingCycle: 'monthly',
        status: 'ACTIVE',
      };

      const findSpy = vi.spyOn(Subscription, 'find').mockImplementation((query) => {
        const rows = query.userId === 'user_bob' ? [bobSub] : [];
        return {
          sort: () => ({
            select: async () => rows,
          }),
        };
      });

      const findOneSpy = vi.spyOn(Subscription, 'findOne').mockImplementation(async (query) => {
        if (query._id === bobSub._id && query.userId === bobSub.userId) {
          return bobSub;
        }
        return null;
      });

      const findOneAndDeleteSpy = vi
        .spyOn(Subscription, 'findOneAndDelete')
        .mockImplementation(async (query) => {
          if (query._id === bobSub._id && query.userId === bobSub.userId) {
            return bobSub;
          }
          return null;
        });

      const listRes = await request(app)
        .get('/api/subscriptions')
        .set('Authorization', `Bearer ${aliceToken}`)
        .set('x-user-id', 'user_bob');

      expect(listRes.status).toBe(200);
      expect(listRes.body.data).toEqual([]);
      expect(findSpy).toHaveBeenCalledWith({ userId: 'user_alice' });

      const updateRes = await request(app)
        .put(`/api/subscriptions/${bobSub._id}`)
        .set('Authorization', `Bearer ${aliceToken}`)
        .set('x-user-id', 'user_bob')
        .send({ name: 'Hacked' });

      expect(updateRes.status).toBe(404);
      expect(findOneSpy).toHaveBeenCalledWith({ _id: bobSub._id, userId: 'user_alice' });

      const deleteRes = await request(app)
        .delete(`/api/subscriptions/${bobSub._id}`)
        .set('Authorization', `Bearer ${aliceToken}`)
        .set('x-user-id', 'user_bob');

      expect(deleteRes.status).toBe(404);
      expect(findOneAndDeleteSpy).toHaveBeenCalledWith({ _id: bobSub._id, userId: 'user_alice' });
    });

    it('prevents User A from accessing User B analytics', async () => {
      const aliceToken = signJwt({ sub: 'user_alice' });

      const aggregateSpy = vi.spyOn(Subscription, 'aggregate').mockImplementation(async (pipeline) => {
        const matchUser = pipeline[0]?.$match?.userId;
        if (matchUser === 'user_bob') {
          return [{ monthlySpend: 999, yearlySpend: 11988, activeCount: 5, trialCount: 0 }];
        }
        return [];
      });

      vi.spyOn(Subscription, 'find').mockImplementation((query) => ({
        lean: async () =>
          query.userId === 'user_bob'
            ? [{ amount: 999, billingCycle: 'monthly', createdAt: new Date() }]
            : [],
      }));

      const res = await request(app)
        .get('/api/analytics/overview')
        .set('Authorization', `Bearer ${aliceToken}`)
        .set('x-user-id', 'user_bob');

      expect(res.status).toBe(200);
      expect(res.body.overview.monthlySpend).toBe(0);
      expect(res.body.overview.activeCount).toBe(0);
      expect(aggregateSpy).toHaveBeenCalled();
      for (const [pipeline] of aggregateSpy.mock.calls) {
        expect(pipeline[0].$match.userId).toBe('user_alice');
      }
    });

    it('prevents User A from reading or updating User B alerts', async () => {
      const aliceToken = signJwt({ sub: 'user_alice' });

      const alertFindSpy = vi.spyOn(AlertRule, 'findOne').mockImplementation(async (query) => {
        if (query.userId === 'user_bob') {
          return { userId: 'user_bob', daysBefore: 14, channels: ['sms'], enabled: true };
        }
        return null;
      });

      const subFindSpy = vi.spyOn(Subscription, 'find').mockImplementation((query) => ({
        sort: async () =>
          query.userId === 'user_bob' ? [{ name: 'Bob Secret Sub', userId: 'user_bob' }] : [],
      }));

      const rulesRes = await request(app)
        .get('/api/alerts/rules')
        .set('Authorization', `Bearer ${aliceToken}`)
        .set('x-user-id', 'user_bob');

      expect(rulesRes.status).toBe(200);
      expect(rulesRes.body.isDefault).toBe(true);
      expect(alertFindSpy).toHaveBeenCalledWith({ userId: 'user_alice' });

      const upcomingRes = await request(app)
        .get('/api/alerts/upcoming')
        .set('Authorization', `Bearer ${aliceToken}`)
        .set('x-user-id', 'user_bob');

      expect(upcomingRes.status).toBe(200);
      expect(upcomingRes.body.subscriptions).toEqual([]);
      expect(subFindSpy).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user_alice' }),
      );
    });
  });
});
