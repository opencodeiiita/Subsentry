import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import app, { createApp, getPrimaryClientUrl, parseAllowedOrigins } from '../src/app.js';
import { AppError, asyncHandler } from '../src/middleware/errorHandler.js';
import { createRateLimiters } from '../src/middleware/rateLimiter.js';
import { Subscription } from '../src/models/Subscription.js';
import { updateSubscription } from '../src/controllers/subscription.controller.js';

const ORIGINAL_ENV = {
  NODE_ENV: process.env.NODE_ENV,
  CLIENT_URL: process.env.CLIENT_URL,
  ENABLE_RATE_LIMIT_IN_TEST: process.env.ENABLE_RATE_LIMIT_IN_TEST,
};

afterEach(() => {
  process.env.NODE_ENV = ORIGINAL_ENV.NODE_ENV;
  if (ORIGINAL_ENV.CLIENT_URL === undefined) {
    delete process.env.CLIENT_URL;
  } else {
    process.env.CLIENT_URL = ORIGINAL_ENV.CLIENT_URL;
  }
  if (ORIGINAL_ENV.ENABLE_RATE_LIMIT_IN_TEST === undefined) {
    delete process.env.ENABLE_RATE_LIMIT_IN_TEST;
  } else {
    process.env.ENABLE_RATE_LIMIT_IN_TEST = ORIGINAL_ENV.ENABLE_RATE_LIMIT_IN_TEST;
  }
  vi.restoreAllMocks();
});

describe('API Security Middleware Hardening (#450)', () => {
  describe('CORS allowlist and origin parsing', () => {
    it('parses comma-separated CLIENT_URL origins cleanly and selects first for OAuth redirects', () => {
      const raw = ' http://localhost:3000/ , https://staging.subsentry.app , invalid-origin ';
      expect(parseAllowedOrigins(raw)).toEqual([
        'http://localhost:3000',
        'https://staging.subsentry.app',
      ]);
      expect(getPrimaryClientUrl(raw)).toBe('http://localhost:3000');
    });

    it('allows listed origins and sets credentials header', async () => {
      const securedApp = createApp({
        clientUrl: 'http://localhost:3000, https://staging.subsentry.app',
        nodeEnv: 'production',
      });

      const res = await request(securedApp)
        .get('/')
        .set('Origin', 'https://staging.subsentry.app');

      expect(res.status).toBe(200);
      expect(res.headers['access-control-allow-origin']).toBe('https://staging.subsentry.app');
      expect(res.headers['access-control-allow-credentials']).toBe('true');
    });

    it('rejects unauthorized and look-alike origins including preflight OPTIONS', async () => {
      const securedApp = createApp({
        clientUrl: 'http://localhost:3000,https://subsentry.app',
        nodeEnv: 'production',
      });

      const rejectedGet = await request(securedApp)
        .get('/')
        .set('Origin', 'http://localhost:3000.evil.example');

      expect(rejectedGet.status).toBe(403);
      expect(rejectedGet.headers['access-control-allow-origin']).toBeUndefined();
      expect(rejectedGet.body).toMatchObject({
        success: false,
        code: 'CORS_ORIGIN_DENIED',
      });

      const rejectedPreflight = await request(securedApp)
        .options('/api/subscriptions')
        .set('Origin', 'https://attacker.example')
        .set('Access-Control-Request-Method', 'POST');

      expect(rejectedPreflight.status).toBe(403);
      expect(rejectedPreflight.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('fails closed in production when CLIENT_URL is unset while still allowing non-browser health checks', async () => {
      const prodApp = createApp({ clientUrl: '', nodeEnv: 'production' });

      const browserRes = await request(prodApp)
        .get('/')
        .set('Origin', 'http://localhost:3000');
      expect(browserRes.status).toBe(403);
      expect(browserRes.body.code).toBe('CORS_ORIGIN_DENIED');

      const healthRes = await request(prodApp).get('/');
      expect(healthRes.status).toBe(200);
    });

    it('redirects Gmail OAuth callback to the first origin when CLIENT_URL has multiple entries', async () => {
      process.env.CLIENT_URL = 'http://localhost:3000,https://staging.subsentry.app';

      const res = await request(app).get('/api/gmail/callback?error=access_denied');

      expect(res.status).toBe(302);
      expect(res.headers.location).toBe('http://localhost:3000/settings?gmail=denied');
    });
  });

  describe('Helmet security headers', () => {
    it('sets Helmet hardening headers and strips X-Powered-By', async () => {
      const res = await request(app).get('/');

      expect(res.status).toBe(200);
      expect(res.headers['x-powered-by']).toBeUndefined();
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
    });
  });

  describe('Global error handler and Mongoose error normalization', () => {
    it('suppresses stack traces and internal error details in NODE_ENV=production for sync and async errors', async () => {
      process.env.NODE_ENV = 'production';
      vi.spyOn(console, 'error').mockImplementation(() => {});

      const testApp = createApp({
        clientUrl: 'http://localhost:3000',
        nodeEnv: 'production',
        registerRoutes(instance) {
          instance.get('/test/sync-boom', () => {
            throw new Error('secret-db-password-leak');
          });
          instance.get(
            '/test/async-boom',
            asyncHandler(async () => {
              throw new Error('sensitive-stack-detail');
            })
          );
        },
      });

      const syncRes = await request(testApp).get('/test/sync-boom');
      expect(syncRes.status).toBe(500);
      expect(syncRes.body).toEqual({
        success: false,
        error: 'Internal server error',
        message: 'Internal server error',
        code: 'INTERNAL_SERVER_ERROR',
      });
      expect(JSON.stringify(syncRes.body)).not.toContain('secret-db-password-leak');

      const asyncRes = await request(testApp).get('/test/async-boom');
      expect(asyncRes.status).toBe(500);
      expect(asyncRes.body).toEqual({
        success: false,
        error: 'Internal server error',
        message: 'Internal server error',
        code: 'INTERNAL_SERVER_ERROR',
      });
      expect(JSON.stringify(asyncRes.body)).not.toContain('sensitive-stack-detail');
    });

    it('normalizes Mongoose ValidationError, CastError, duplicate key, AppError, and malformed JSON', async () => {
      const testApp = createApp({
        registerRoutes(instance) {
          instance.get('/test/validation-err', (_req, _res, next) => {
            const err = new mongoose.Error.ValidationError();
            err.addError(
              'amount',
              new mongoose.Error.ValidatorError({ path: 'amount', message: 'Amount must be >= 0' })
            );
            next(err);
          });
          instance.get('/test/cast-err', (_req, _res, next) => {
            next(new mongoose.Error.CastError('ObjectId', 'bad-id', '_id'));
          });
          instance.get('/test/dup-err', (_req, _res, next) => {
            const err = new Error('E11000 duplicate key');
            err.code = 11000;
            next(err);
          });
          instance.get('/test/app-err', (_req, _res, next) => {
            next(new AppError('Subscription locked', 403, 'LOCKED'));
          });
          instance.post('/test/echo', (req, res) => res.json(req.body));
        },
      });

      const valRes = await request(testApp).get('/test/validation-err');
      expect(valRes.status).toBe(400);
      expect(valRes.body).toMatchObject({
        success: false,
        code: 'VALIDATION_ERROR',
        details: [{ field: 'amount', message: 'Amount must be >= 0' }],
      });

      const castRes = await request(testApp).get('/test/cast-err');
      expect(castRes.status).toBe(400);
      expect(castRes.body).toMatchObject({
        success: false,
        code: 'INVALID_ID',
      });

      const dupRes = await request(testApp).get('/test/dup-err');
      expect(dupRes.status).toBe(409);
      expect(dupRes.body.code).toBe('DUPLICATE_RESOURCE');

      const appErrRes = await request(testApp).get('/test/app-err');
      expect(appErrRes.status).toBe(403);
      expect(appErrRes.body).toMatchObject({
        success: false,
        error: 'Subscription locked',
        code: 'LOCKED',
      });

      const badJsonRes = await request(testApp)
        .post('/test/echo')
        .set('Content-Type', 'application/json')
        .send('{"broken":');
      expect(badJsonRes.status).toBe(400);
      expect(badJsonRes.body.code).toBe('INVALID_JSON');

      const notFoundRes = await request(testApp).get('/test/nonexistent-route');
      expect(notFoundRes.status).toBe(404);
      expect(notFoundRes.body).toMatchObject({
        success: false,
        code: 'NOT_FOUND',
      });
    });

    it('forwards subscription controller Mongoose CastError and unexpected errors to errorHandler', async () => {
      process.env.NODE_ENV = 'production';
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(Subscription, 'findOne').mockRejectedValueOnce(
        new mongoose.Error.CastError('ObjectId', 'bad-sub-id', '_id')
      );

      const testApp = createApp({
        nodeEnv: 'production',
        registerRoutes(instance) {
          instance.put('/test/subs/:id', (req, res, next) => {
            req.user = { id: 'user_1' };
            return updateSubscription(req, res, next);
          });
        },
      });

      const castRes = await request(testApp).put('/test/subs/bad-sub-id').send({ name: 'Test' });
      expect(castRes.status).toBe(400);
      expect(castRes.body).toMatchObject({
        success: false,
        code: 'INVALID_ID',
      });

      vi.spyOn(Subscription, 'findOne').mockRejectedValueOnce(new Error('mongo-uri-secret'));
      const hiddenRes = await request(testApp).put('/test/subs/123').send({ name: 'Test' });
      expect(hiddenRes.status).toBe(500);
      expect(hiddenRes.body).toEqual({
        success: false,
        error: 'Internal server error',
        message: 'Internal server error',
        code: 'INTERNAL_SERVER_ERROR',
      });
      expect(JSON.stringify(hiddenRes.body)).not.toContain('mongo-uri-secret');
    });
  });

  describe('Tiered API & Gmail rate limiting', () => {
    it('returns structured 429 JSON with CORS headers when threshold is exceeded', async () => {
      const limitedApp = createApp({
        clientUrl: 'http://localhost:3000',
        nodeEnv: 'production',
        rateLimit: {
          skipInTest: false,
          windowMs: 60_000,
          apiMax: 5,
          gmailMax: 4,
          gmailSensitiveMax: 2,
        },
      });

      // Sensitive Gmail endpoint stops at 3rd call (gmailSensitiveMax = 2)
      const first = await request(limitedApp).get('/api/gmail/auth').set('Origin', 'http://localhost:3000');
      const second = await request(limitedApp).get('/api/gmail/auth').set('Origin', 'http://localhost:3000');
      const third = await request(limitedApp).get('/api/gmail/auth').set('Origin', 'http://localhost:3000');

      expect(first.status).toBe(401);
      expect(second.status).toBe(401);
      expect(third.status).toBe(429);
      expect(third.headers['access-control-allow-origin']).toBe('http://localhost:3000');
      expect(third.body).toMatchObject({
        success: false,
        code: 'GMAIL_ACTION_RATE_LIMIT_EXCEEDED',
      });
      expect(typeof third.body.error).toBe('string');
      expect(typeof third.body.retryAfter).toBe('number');

      // General /api endpoint remains unaffected by Gmail auth saturation until apiMax
      const apiRes = await request(limitedApp).get('/api/subscriptions');
      expect(apiRes.status).toBe(401);
    });

    it('enforces general /api rate limiting cleanly while skipping by default under NODE_ENV=test', async () => {
      // Under default test app, 15 rapid requests do not lock out tests
      for (let i = 0; i < 15; i += 1) {
        const res = await request(app).get('/api/gmail/auth');
        expect(res.status).toBe(401);
      }

      // With rate limiting active and apiMax: 2, 3rd call hits 429
      const strictApiApp = createApp({
        rateLimit: {
          skipInTest: false,
          windowMs: 60_000,
          apiMax: 2,
          gmailMax: 10,
          gmailSensitiveMax: 10,
        },
      });

      expect((await request(strictApiApp).get('/api/subscriptions')).status).toBe(401);
      expect((await request(strictApiApp).get('/api/subscriptions')).status).toBe(401);
      const blocked = await request(strictApiApp).get('/api/subscriptions');
      expect(blocked.status).toBe(429);
      expect(blocked.body).toMatchObject({
        success: false,
        code: 'RATE_LIMIT_EXCEEDED',
      });
    });

    it('keys rate limits per authenticated user so separate users on one IP do not collide', async () => {
      const userKeyApp = express();
      const { apiLimiter } = createRateLimiters({ skipInTest: false, windowMs: 60_000, apiMax: 1 });
      userKeyApp.use((req, _res, next) => {
        req.user = { id: String(req.headers['x-mock-uid'] || '') };
        next();
      });
      userKeyApp.use('/api', apiLimiter);
      userKeyApp.get('/api/ping', (req, res) => res.json({ uid: req.user.id }));

      expect((await request(userKeyApp).get('/api/ping').set('x-mock-uid', 'user_a')).status).toBe(200);
      expect((await request(userKeyApp).get('/api/ping').set('x-mock-uid', 'user_a')).status).toBe(429);
      // Distinct authenticated user from same test IP is still allowed cleanly
      expect((await request(userKeyApp).get('/api/ping').set('x-mock-uid', 'user_b')).status).toBe(200);
    });
  });
});
