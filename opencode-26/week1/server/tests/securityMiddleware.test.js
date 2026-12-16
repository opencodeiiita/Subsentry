import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import app, { createApp, parseAllowedOrigins } from '../src/app.js';
import { AppError, asyncHandler } from '../src/middleware/errorHandler.js';
import { createRateLimiter } from '../src/middleware/rateLimiter.js';

const LOCAL_ORIGIN = ['http', 'localhost:3000'].join('://');
const STAGING_ORIGIN = ['https', 'staging.subsentry.app'].join('://');
const PROD_ORIGIN = ['https', 'subsentry.app'].join('://');
const EVIL_ORIGIN = ['https', 'evil.example.test'].join('://');

const ORIGINAL_ENV = {
  NODE_ENV: process.env.NODE_ENV,
  CLIENT_URL: process.env.CLIENT_URL,
  ENABLE_RATE_LIMIT_IN_TESTS: process.env.ENABLE_RATE_LIMIT_IN_TESTS,
};

afterEach(() => {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

describe('API Security, Error Handling & Rate Limiting Baseline (#450)', () => {
  describe('Helmet security headers', () => {
    it('sets standard Helmet security headers and hides x-powered-by', async () => {
      const res = await request(app).get('/');

      expect(res.status).toBe(200);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-dns-prefetch-control']).toBe('off');
      expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
      expect(res.headers['x-powered-by']).toBeUndefined();
    });
  });

  describe('CORS origin allowlist', () => {
    it('parses comma-separated CLIENT_URL origins and trims trailing slashes', () => {
      expect(
        parseAllowedOrigins(` ${LOCAL_ORIGIN}/ , ${STAGING_ORIGIN}/ , `)
      ).toEqual([LOCAL_ORIGIN, STAGING_ORIGIN]);
    });

    it('allows configured CLIENT_URL origins and rejects unauthorized origins with 403 JSON', async () => {
      process.env.CLIENT_URL = `${LOCAL_ORIGIN},${STAGING_ORIGIN}`;

      const allowedLocal = await request(app)
        .get('/')
        .set('Origin', LOCAL_ORIGIN);
      expect(allowedLocal.status).toBe(200);
      expect(allowedLocal.headers['access-control-allow-origin']).toBe(LOCAL_ORIGIN);
      expect(allowedLocal.headers['access-control-allow-credentials']).toBe('true');

      const allowedStaging = await request(app)
        .get('/')
        .set('Origin', STAGING_ORIGIN);
      expect(allowedStaging.status).toBe(200);
      expect(allowedStaging.headers['access-control-allow-origin']).toBe(STAGING_ORIGIN);

      const denied = await request(app)
        .get('/')
        .set('Origin', EVIL_ORIGIN);
      expect(denied.status).toBe(403);
      expect(denied.headers['access-control-allow-origin']).toBeUndefined();
      expect(denied.body).toEqual({
        success: false,
        error: expect.objectContaining({
          code: 'CORS_ORIGIN_DENIED',
          message: 'Origin not allowed by CORS policy',
        }),
      });
    });

    it('allows requests without an Origin header (healthchecks / server-to-server)', async () => {
      process.env.CLIENT_URL = PROD_ORIGIN;

      const res = await request(app).get('/');
      expect(res.status).toBe(200);
    });

    it('fails closed in production when CLIENT_URL is not configured', async () => {
      process.env.NODE_ENV = 'production';
      delete process.env.CLIENT_URL;

      const res = await request(app)
        .get('/')
        .set('Origin', EVIL_ORIGIN);

      expect(res.status).toBe(403);
      expect(res.body).toEqual({
        success: false,
        error: {
          code: 'CORS_ORIGIN_DENIED',
          message: 'Origin not allowed by CORS policy',
        },
      });
    });
  });

  describe('Global error handler', () => {
    const testApp = createApp({
      extraRoutes: (instance) => {
        instance.get('/test/sync-crash', () => {
          throw new Error('Sensitive database password leaked');
        });
        instance.get(
          '/test/async-crash',
          asyncHandler(async () => {
            throw new Error('Unhandled async socket error');
          })
        );
        instance.get('/test/mongoose-validation', (_req, _res, next) => {
          const err = new Error('Validation failed');
          err.name = 'ValidationError';
          err.errors = {
            amount: { path: 'amount', message: 'Amount must be >= 0', kind: 'min' },
            billingCycle: { path: 'billingCycle', message: 'Invalid cycle', kind: 'enum' },
          };
          next(err);
        });
        instance.get('/test/mongoose-cast', (_req, _res, next) => {
          const err = new Error('Cast to ObjectId failed');
          err.name = 'CastError';
          err.path = '_id';
          err.kind = 'ObjectId';
          next(err);
        });
        instance.get('/test/duplicate-key', (_req, _res, next) => {
          const err = new Error('E11000 duplicate key error');
          err.code = 11000;
          err.keyValue = { email: 'user@example.test' };
          next(err);
        });
        instance.get('/test/app-error', (_req, _res, next) => {
          next(new AppError('Custom bad request', { statusCode: 400, code: 'BAD_INPUT' }));
        });
        instance.post('/test/echo', (req, res) => {
          res.status(200).json({ received: req.body });
        });
      },
    });

    it('masks unhandled sync and async error messages and omits stack traces in production', async () => {
      process.env.NODE_ENV = 'production';

      const syncRes = await request(testApp).get('/test/sync-crash');
      expect(syncRes.status).toBe(500);
      expect(syncRes.body).toEqual({
        success: false,
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Internal server error',
        },
      });
      expect(syncRes.body.error.stack).toBeUndefined();

      const asyncRes = await request(testApp).get('/test/async-crash');
      expect(asyncRes.status).toBe(500);
      expect(asyncRes.body).toEqual({
        success: false,
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Internal server error',
        },
      });
      expect(asyncRes.body.error.stack).toBeUndefined();
    });

    it('normalizes Mongoose ValidationError and CastError into 400 structured JSON', async () => {
      process.env.NODE_ENV = 'production';

      const validationRes = await request(testApp).get('/test/mongoose-validation');
      expect(validationRes.status).toBe(400);
      expect(validationRes.body).toEqual({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Amount must be >= 0',
          details: [
            { field: 'amount', message: 'Amount must be >= 0', kind: 'min' },
            { field: 'billingCycle', message: 'Invalid cycle', kind: 'enum' },
          ],
        },
      });

      const castRes = await request(testApp).get('/test/mongoose-cast');
      expect(castRes.status).toBe(400);
      expect(castRes.body).toEqual({
        success: false,
        error: {
          code: 'INVALID_ID',
          message: 'Invalid value for field "_id"',
          details: [{ field: '_id', message: 'Invalid ObjectId' }],
        },
      });
    });

    it('normalizes Mongo duplicate key (11000) into 409 and malformed JSON into 400', async () => {
      process.env.NODE_ENV = 'production';

      const dupRes = await request(testApp).get('/test/duplicate-key');
      expect(dupRes.status).toBe(409);
      expect(dupRes.body).toEqual({
        success: false,
        error: {
          code: 'DUPLICATE_RESOURCE',
          message: 'Duplicate value for email',
          details: { fields: ['email'] },
        },
      });

      const jsonRes = await request(testApp)
        .post('/test/echo')
        .set('Content-Type', 'application/json')
        .send('{"broken":');
      expect(jsonRes.status).toBe(400);
      expect(jsonRes.body).toEqual({
        success: false,
        error: {
          code: 'INVALID_JSON',
          message: 'Malformed JSON in request body',
        },
      });
    });

    it('returns structured 404 JSON for unknown routes', async () => {
      const res = await request(testApp).get('/api/nonexistent-endpoint');
      expect(res.status).toBe(404);
      expect(res.body).toEqual({
        success: false,
        error: {
          code: 'NOT_FOUND',
          message: 'Route GET /api/nonexistent-endpoint not found',
        },
      });
    });
  });

  describe('Rate limiting', () => {
    it('returns 429 with consistent JSON payload when threshold is exceeded', async () => {
      const strictLimiter = createRateLimiter({
        windowMs: 60_000,
        max: 2,
        message: 'Too many requests on sensitive endpoint.',
        skipInTest: false,
      });

      const limitedApp = createApp({
        gmailStrictLimiter: strictLimiter,
        extraRoutes: (instance) => {
          instance.post('/api/gmail/sync', (_req, res) => res.status(200).json({ ok: true }));
        },
      });

      const r1 = await request(limitedApp).post('/api/gmail/sync');
      const r2 = await request(limitedApp).post('/api/gmail/sync');
      const r3 = await request(limitedApp).post('/api/gmail/sync');

      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r3.status).toBe(429);
      expect(r3.body).toEqual({
        success: false,
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many requests on sensitive endpoint.',
          retryAfterSeconds: 60,
        },
      });
    });

    it('does not lock out test suites when NODE_ENV=test by default', async () => {
      process.env.NODE_ENV = 'test';
      delete process.env.ENABLE_RATE_LIMIT_IN_TESTS;

      const testSkippedLimiter = createRateLimiter({
        windowMs: 60_000,
        max: 1,
        skipInTest: true,
      });

      const skippedApp = createApp({
        generalLimiter: testSkippedLimiter,
        extraRoutes: (instance) => {
          instance.get('/api/ping-test', (_req, res) => res.status(200).json({ ok: true }));
        },
      });

      for (let i = 0; i < 5; i += 1) {
        const res = await request(skippedApp).get('/api/ping-test');
        expect(res.status).toBe(200);
      }
    });
  });
});
