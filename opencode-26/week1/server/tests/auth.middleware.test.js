import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../src/app.js';
import { AlertRule } from '../src/models/AlertRule.js';
import { Subscription } from '../src/models/Subscription.js';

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

const base64UrlEncode = (input) => {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(JSON.stringify(input));
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
};

const signClerkJwt = (payloadOverrides = {}, signingKey = privateKey) => {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA', kid: 'test-key-1' };
  const payload = {
    sub: 'user_alice_123',
    iss: 'https://clerk.subsentry.test',
    azp: 'http://localhost:3000',
    iat: nowSec - 10,
    nbf: nowSec - 10,
    exp: nowSec + 300,
    sid: 'sess_abc123',
    ...payloadOverrides,
  };

  const encodedHeader = base64UrlEncode(header);
  const encodedPayload = base64UrlEncode(payload);
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput), signingKey);
  return `${signingInput}.${base64UrlEncode(signature)}`;
};

describe('Cryptographic Clerk JWT Verification & Auth Middleware', () => {
  const savedEnv = {};

  beforeAll(() => {
    for (const key of [
      'CLERK_JWT_KEY',
      'CLERK_SECRET_KEY',
      'CLERK_ISSUER',
      'CLERK_AUTHORIZED_PARTIES',
      'CLERK_CLOCK_SKEW_MS',
    ]) {
      savedEnv[key] = process.env[key];
    }

    process.env.CLERK_JWT_KEY = publicKey;
    delete process.env.CLERK_SECRET_KEY;
    process.env.CLERK_ISSUER = 'https://clerk.subsentry.test';
    process.env.CLERK_AUTHORIZED_PARTIES = 'http://localhost:3000';
    process.env.CLERK_CLOCK_SKEW_MS = '5000';
  });

  afterAll(() => {
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe('Token validation and rejection rules', () => {
    it('authenticates a valid Clerk RS256 JWT and populates req.user.id from sub', async () => {
      const token = signClerkJwt({ sub: 'user_valid_001' });
      const findSpy = vi.spyOn(Subscription, 'find').mockReturnValue({
        sort: () => ({
          select: async () => [],
        }),
      });

      const res = await request(app)
        .get('/api/subscriptions')
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(findSpy).toHaveBeenCalledWith({ userId: 'user_valid_001' });
    });

    it('rejects a JWT with a forged signature with 401', async () => {
      const forgedToken = signClerkJwt({ sub: 'user_victim_999' }, attackerPrivateKey);

      const res = await request(app)
        .get('/api/subscriptions')
        .set('Authorization', `Bearer ${forgedToken}`);

      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({
        success: false,
        message: 'Unauthorized',
      });
    });

    it('rejects a tampered JWT payload with 401', async () => {
      const validToken = signClerkJwt({ sub: 'user_alice_123' });
      const [header, , signature] = validToken.split('.');
      const tamperedPayload = base64UrlEncode({
        sub: 'user_admin_999',
        iss: 'https://clerk.subsentry.test',
        azp: 'http://localhost:3000',
        exp: Math.floor(Date.now() / 1000) + 300,
      });

      const res = await request(app)
        .get('/api/subscriptions')
        .set('Authorization', `Bearer ${header}.${tamperedPayload}.${signature}`);

      expect(res.status).toBe(401);
      expect(res.body.message).toBe('Unauthorized');
    });

    it('rejects an expired JWT beyond clock skew tolerance with 401', async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const expiredToken = signClerkJwt({ exp: nowSec - 30 });

      const res = await request(app)
        .get('/api/subscriptions')
        .set('Authorization', `Bearer ${expiredToken}`);

      expect(res.status).toBe(401);
      expect(res.body.message).toBe('Unauthorized');
    });

    it('accepts a token within configured 5-second clock skew tolerance', async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const slightlyExpiredToken = signClerkJwt({ sub: 'user_skew_ok', exp: nowSec - 2 });

      vi.spyOn(Subscription, 'find').mockReturnValue({
        sort: () => ({
          select: async () => [],
        }),
      });

      const res = await request(app)
        .get('/api/subscriptions')
        .set('Authorization', `Bearer ${slightlyExpiredToken}`);

      expect(res.status).toBe(200);
    });

    it('rejects a token whose nbf claim is in the future beyond clock skew tolerance', async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const futureToken = signClerkJwt({ nbf: nowSec + 30 });

      const res = await request(app)
        .get('/api/subscriptions')
        .set('Authorization', `Bearer ${futureToken}`);

      expect(res.status).toBe(401);
    });

    it('rejects a token with an invalid issuer (iss)', async () => {
      const wrongIssuerToken = signClerkJwt({ iss: 'https://evil.example.com' });

      const res = await request(app)
        .get('/api/subscriptions')
        .set('Authorization', `Bearer ${wrongIssuerToken}`);

      expect(res.status).toBe(401);
    });

    it('rejects a token from an unauthorized party (azp)', async () => {
      const wrongAzpToken = signClerkJwt({ azp: 'https://phishing-site.example.com' });

      const res = await request(app)
        .get('/api/subscriptions')
        .set('Authorization', `Bearer ${wrongAzpToken}`);

      expect(res.status).toBe(401);
    });

    it('rejects malformed Authorization headers with 401', async () => {
      for (const badHeader of ['Bearer not-a-jwt', 'Bearer ', 'Basic dXNlcjpwYXNz', 'raw-token']) {
        const res = await request(app)
          .get('/api/subscriptions')
          .set('Authorization', badHeader);

        expect(res.status).toBe(401);
        expect(res.body.message).toBe('Unauthorized');
      }
    });

    it('rejects missing Authorization header on protected routes with 401', async () => {
      const [subsRes, analyticsRes, alertsRes] = await Promise.all([
        request(app).get('/api/subscriptions'),
        request(app).get('/api/analytics/overview'),
        request(app).get('/api/alerts/rules'),
      ]);

      expect(subsRes.status).toBe(401);
      expect(analyticsRes.status).toBe(401);
      expect(alertsRes.status).toBe(401);
    });
  });

  describe('Removal of x-user-id fallback', () => {
    it('completely ignores x-user-id when no Authorization header is sent', async () => {
      const res = await request(app)
        .get('/api/subscriptions')
        .set('x-user-id', 'user_victim_123');

      expect(res.status).toBe(401);
      expect(res.body.message).toBe('Unauthorized');
    });

    it('rejects with 401 when request has an invalid Bearer token AND a valid-looking x-user-id', async () => {
      const forgedToken = signClerkJwt({ sub: 'user_victim_123' }, attackerPrivateKey);

      const res = await request(app)
        .get('/api/subscriptions')
        .set('Authorization', `Bearer ${forgedToken}`)
        .set('x-user-id', 'user_victim_123');

      expect(res.status).toBe(401);
      expect(res.body.message).toBe('Unauthorized');
    });
  });

  describe('Public endpoints remain accessible without Bearer tokens', () => {
    it('allows GET / public healthcheck without authentication', async () => {
      const res = await request(app).get('/');
      expect(res.status).toBe(200);
      expect(res.text).toContain('SubSentry API running');
    });

    it('allows GET /api/gmail/callback to process OAuth state without a Bearer header', async () => {
      const res = await request(app).get('/api/gmail/callback?code=test_code&state=unknown_state');
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('gmail=error&message=invalid_state');
    });
  });

  describe('Cross-user tenant isolation across subscriptions, analytics, and alerts', () => {
    it('prevents User A from accessing or modifying User B subscriptions even with x-user-id spoofing', async () => {
      const aliceToken = signClerkJwt({ sub: 'user_alice' });
      const bobSubId = '65f1a2b3c4d5e6f7a8b9c0d1';

      const deleteSpy = vi.spyOn(Subscription, 'findOneAndDelete').mockResolvedValue(null);
      const updateSpy = vi.spyOn(Subscription, 'findOne').mockResolvedValue(null);

      const delRes = await request(app)
        .delete(`/api/subscriptions/${bobSubId}`)
        .set('Authorization', `Bearer ${aliceToken}`)
        .set('x-user-id', 'user_bob');

      expect(delRes.status).toBe(404);
      expect(deleteSpy).toHaveBeenCalledWith({ _id: bobSubId, userId: 'user_alice' });

      const putRes = await request(app)
        .put(`/api/subscriptions/${bobSubId}`)
        .set('Authorization', `Bearer ${aliceToken}`)
        .set('x-user-id', 'user_bob')
        .send({ amount: 0 });

      expect(putRes.status).toBe(404);
      expect(updateSpy).toHaveBeenCalledWith({ _id: bobSubId, userId: 'user_alice' });
    });

    it('scopes analytics queries strictly to the authenticated JWT sub claim', async () => {
      const aliceToken = signClerkJwt({ sub: 'user_alice' });

      const aggSpy = vi.spyOn(Subscription, 'aggregate').mockResolvedValue([]);
      const findSpy = vi.spyOn(Subscription, 'find').mockReturnValue({
        lean: async () => [],
      });

      const res = await request(app)
        .get('/api/analytics/overview')
        .set('Authorization', `Bearer ${aliceToken}`)
        .set('x-user-id', 'user_bob');

      expect(res.status).toBe(200);
      expect(aggSpy.mock.calls[0][0][0].$match.userId).toBe('user_alice');
      expect(findSpy.mock.calls[0][0].userId).toBe('user_alice');
    });

    it('scopes alert rules and upcoming renewals strictly to the authenticated JWT sub claim', async () => {
      const aliceToken = signClerkJwt({ sub: 'user_alice' });

      const ruleFindSpy = vi.spyOn(AlertRule, 'findOne').mockResolvedValue(null);
      const subFindSpy = vi.spyOn(Subscription, 'find').mockReturnValue({
        sort: async () => [],
      });

      const rulesRes = await request(app)
        .get('/api/alerts/rules')
        .set('Authorization', `Bearer ${aliceToken}`)
        .set('x-user-id', 'user_bob');

      expect(rulesRes.status).toBe(200);
      expect(ruleFindSpy).toHaveBeenCalledWith({ userId: 'user_alice' });

      const upcomingRes = await request(app)
        .get('/api/alerts/upcoming')
        .set('Authorization', `Bearer ${aliceToken}`)
        .set('x-user-id', 'user_bob');

      expect(upcomingRes.status).toBe(200);
      expect(subFindSpy.mock.calls[0][0].userId).toBe('user_alice');
    });
  });
});


