import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, parseAllowedOrigins } from '../src/app.js';
import { AppError, asyncHandler } from '../src/middleware/errorHandler.js';

const ORIGINAL_NODE_ENV = process.env.NODE_ENV;
const ORIGINAL_CLIENT_URL = process.env.CLIENT_URL;
const ORIGINAL_ENABLE_RL = process.env.ENABLE_RATE_LIMIT_IN_TEST;

afterEach(() => {
  process.env.NODE_ENV = ORIGINAL_NODE_ENV;
  if (ORIGINAL_CLIENT_URL === undefined) {
    delete process.env.CLIENT_URL;
  } else {
    process.env.CLIENT_URL = ORIGINAL_CLIENT_URL;
  }
  if (ORIGINAL_ENABLE_RL === undefined) {
    delete process.env.ENABLE_RATE_LIMIT_IN_TEST;
  } else {
    process.env.ENABLE_RATE_LIMIT_IN_TEST = ORIGINAL_ENABLE_RL;
  }
});

describe('Security middleware, CORS, error handling & rate limiting (#450)', () => {
  describe('Helmet security headers', () => {
    it('sets standard security headers and hides X-Powered-By', async () => {
      const app = createApp();
      const res = await request(app).get('/');

      expect(res.status).toBe(200);
      expect(res.headers['x-powered-by']).toBeUndefined();
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBeDefined();
      expect(res.headers['content-security-policy']).toBeDefined();
    });
  });

  describe('CORS origin allowlist via CLIENT_URL', () => {
    it('parses comma-separated CLIENT_URL origins and trims trailing slashes', () => {
      expect(
        parseAllowedOrigins(' http://localhost:3000/ , https://staging.subsentry.app/ ')
      ).toEqual(['http://localhost:3000', 'https://staging.subsentry.app']);
    });

    it('allows configured origins and sets Access-Control-Allow-Origin + credentials', async () => {
      process.env.CLIENT_URL = 'http://localhost:3000,https://staging.subsentry.app';
      const app = createApp();

      const localRes = await request(app)
        .get('/')
        .set('Origin', 'http://localhost:3000');

      expect(localRes.status).toBe(200);
      expect(localRes.headers['access-control-allow-origin']).toBe('http://localhost:3000');
      expect(localRes.headers['access-control-allow-credentials']).toBe('true');

      const stagingRes = await request(app)
        .get('/')
        .set('Origin', 'https://staging.subsentry.app');

      expect(stagingRes.status).toBe(200);
      expect(stagingRes.headers['access-control-allow-origin']).toBe(
        'https://staging.subsentry.app'
      );
    });

    it('rejects unauthorized origins with 403 and no Access-Control-Allow-Origin header', async () => {
      process.env.CLIENT_URL = 'http://localhost:3000,https://staging.subsentry.app';
      const app = createApp();

      const res = await request(app)
        .get('/')
        .set('Origin', 'https://evil.example.com');

      expect(res.status).toBe(403);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
      expect(res.body).toMatchObject({
        success: false,
        code: 'CORS_NOT_ALLOWED',
        error: 'Origin is not allowed by CORS policy',
      });
    });

    it('fails closed in production when CLIENT_URL is not configured', async () => {
      process.env.NODE_ENV = 'production';
      delete process.env.CLIENT_URL;
      const app = createApp();

      const res = await request(app)
        .get('/')
        .set('Origin', 'https://any-origin.example.com');

      expect(res.status).toBe(403);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
      expect(res.body).toEqual({
        success: false,
        error: 'Origin is not allowed by CORS policy',
        code: 'CORS_NOT_ALLOWED',
      });
    });
  });

  describe('Global error handler & error normalization', () => {
    const buildAppWithTestRoutes = () =>
      createApp({
        registerExtraRoutes: (app) => {
          app.get('/api/_test/sync-error', () => {
            throw new Error('Sensitive database connection string leaked');
          });

          app.get(
            '/api/_test/async-error',
            asyncHandler(async () => {
              throw new Error('Unexpected async failure');
            })
          );

          app.get('/api/_test/validation-error', (_req, _res, next) => {
            const validationErr = new Error('Subscription validation failed');
            validationErr.name = 'ValidationError';
            validationErr.errors = {
              amount: { path: 'amount', message: 'Amount must be >= 0' },
              name: { path: 'name', message: 'Name is required' },
            };
            next(validationErr);
          });

          app.get('/api/_test/cast-error', (_req, _res, next) => {
            const castErr = new Error('Cast to ObjectId failed');
            castErr.name = 'CastError';
            castErr.path = '_id';
            castErr.kind = 'ObjectId';
            next(castErr);
          });

          app.get('/api/_test/app-error', (_req, _res, next) => {
            next(new AppError('Invalid subscription state', 422, 'INVALID_STATE'));
          });

          app.post('/api/_test/json', (req, res) => {
            res.json({ received: req.body });
          });
        },
      });

    it('normalizes Mongoose ValidationError into a structured 400 response', async () => {
      const app = buildAppWithTestRoutes();
      const res = await request(app).get('/api/_test/validation-error');

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        success: false,
        code: 'VALIDATION_ERROR',
      });
      expect(res.body.details).toEqual([
        { field: 'amount', message: 'Amount must be >= 0' },
        { field: 'name', message: 'Name is required' },
      ]);
    });

    it('normalizes Mongoose CastError into a structured 400 response', async () => {
      const app = buildAppWithTestRoutes();
      const res = await request(app).get('/api/_test/cast-error');

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        success: false,
        code: 'INVALID_INPUT',
        error: 'Invalid value for _id',
      });
    });

    it('normalizes malformed JSON bodies into a 400 response', async () => {
      const app = buildAppWithTestRoutes();
      const res = await request(app)
        .post('/api/_test/json')
        .set('Content-Type', 'application/json')
        .send('{"broken":');

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        success: false,
        code: 'INVALID_JSON',
        error: 'Malformed JSON in request body',
      });
    });

    it('hides stack traces and internal error details for sync/async 500 errors in production', async () => {
      process.env.NODE_ENV = 'production';
      const app = buildAppWithTestRoutes();

      const syncRes = await request(app).get('/api/_test/sync-error');
      expect(syncRes.status).toBe(500);
      expect(syncRes.body).toEqual({
        success: false,
        error: 'Internal server error',
        code: 'INTERNAL_SERVER_ERROR',
      });
      expect(syncRes.body.stack).toBeUndefined();

      const asyncRes = await request(app).get('/api/_test/async-error');
      expect(asyncRes.status).toBe(500);
      expect(asyncRes.body).toEqual({
        success: false,
        error: 'Internal server error',
        code: 'INTERNAL_SERVER_ERROR',
      });
      expect(asyncRes.body.stack).toBeUndefined();
    });

    it('preserves operational AppError messages in production without leaking stack traces', async () => {
      process.env.NODE_ENV = 'production';
      const app = buildAppWithTestRoutes();

      const res = await request(app).get('/api/_test/app-error');
      expect(res.status).toBe(422);
      expect(res.body).toEqual({
        success: false,
        error: 'Invalid subscription state',
        code: 'INVALID_STATE',
      });
      expect(res.body.stack).toBeUndefined();
    });

    it('returns structured 404 JSON for unknown routes', async () => {
      const app = buildAppWithTestRoutes();
      const res = await request(app).get('/api/non-existent-endpoint');

      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({
        success: false,
        code: 'NOT_FOUND',
      });
    });
  });

  describe('Rate limiting (429 responses)', () => {
    it('enforces stricter rate limit on sensitive Gmail endpoints and returns structured 429 JSON', async () => {
      const app = createApp({
        rateLimits: {
          skipInTest: false,
          apiMax: 50,
          gmailMax: 20,
          gmailStrictMax: 2,
          gmailStrictWindowMs: 60_000,
        },
      });

      const first = await request(app).get('/api/gmail/auth');
      const second = await request(app).get('/api/gmail/auth');
      const third = await request(app).get('/api/gmail/auth');

      expect(first.status).not.toBe(429);
      expect(second.status).not.toBe(429);
      expect(third.status).toBe(429);
      expect(third.headers['retry-after']).toBeDefined();
      expect(third.body).toMatchObject({
        success: false,
        code: 'RATE_LIMIT_EXCEEDED',
      });
      expect(typeof third.body.error).toBe('string');
      expect(typeof third.body.retryAfter).toBe('number');
    });

    it('enforces general API rate limit when threshold is exceeded', async () => {
      const app = createApp({
        rateLimits: {
          skipInTest: false,
          apiMax: 2,
          apiWindowMs: 60_000,
        },
      });

      const r1 = await request(app).get('/api/subscriptions');
      const r2 = await request(app).get('/api/subscriptions');
      const r3 = await request(app).get('/api/subscriptions');

      expect(r1.status).toBe(401);
      expect(r2.status).toBe(401);
      expect(r3.status).toBe(429);
      expect(r3.body).toMatchObject({
        success: false,
        code: 'RATE_LIMIT_EXCEEDED',
        error: 'Too many API requests. Please try again later.',
      });
    });

    it('skips rate limiting by default in NODE_ENV=test so test suites are not locked out', async () => {
      const app = createApp({
        rateLimits: {
          apiMax: 1,
          gmailStrictMax: 1,
        },
      });

      for (let i = 0; i < 4; i += 1) {
        const res = await request(app).get('/api/gmail/auth');
        expect(res.status).not.toBe(429);
      }
    });
  });
});
