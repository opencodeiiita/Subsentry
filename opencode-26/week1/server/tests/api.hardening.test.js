import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import app, { createApp } from '../src/app.js';
import { AppError, asyncHandler, errorHandler, notFoundHandler } from '../src/middleware/errorHandler.js';
import { createRateLimiter } from '../src/middleware/rateLimiter.js';

describe('API Error Handling, CORS, Security Headers & Rate Limiting (#450)', () => {
  const originalClientUrl = process.env.CLIENT_URL;
  const originalNodeEnv = process.env.NODE_ENV;
  const originalRateLimitInTest = process.env.ENABLE_RATE_LIMIT_IN_TEST;

  afterEach(() => {
    if (originalClientUrl === undefined) delete process.env.CLIENT_URL;
    else process.env.CLIENT_URL = originalClientUrl;

    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;

    if (originalRateLimitInTest === undefined) delete process.env.ENABLE_RATE_LIMIT_IN_TEST;
    else process.env.ENABLE_RATE_LIMIT_IN_TEST = originalRateLimitInTest;
  });

  describe('Security headers (Helmet)', () => {
    it('sets standard security headers on responses', async () => {
      const res = await request(app).get('/');
      expect(res.status).toBe(200);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
    });
  });

  describe('CORS origin allowlist', () => {
    it('allows configured comma-separated origins and requests without an Origin header', async () => {
      process.env.CLIENT_URL = 'http://localhost:3000, https://app.subsentry.dev/';

      const noOriginRes = await request(app).get('/');
      expect(noOriginRes.status).toBe(200);

      const allowedLocal = await request(app)
        .get('/')
        .set('Origin', 'http://localhost:3000');
      expect(allowedLocal.status).toBe(200);
      expect(allowedLocal.headers['access-control-allow-origin']).toBe('http://localhost:3000');

      const allowedProd = await request(app)
        .get('/')
        .set('Origin', 'https://app.subsentry.dev');
      expect(allowedProd.status).toBe(200);
      expect(allowedProd.headers['access-control-allow-origin']).toBe('https://app.subsentry.dev');
    });

    it('rejects unauthorized origins with 403 JSON when CLIENT_URL is configured', async () => {
      process.env.CLIENT_URL = 'http://localhost:3000';

      const res = await request(app)
        .get('/')
        .set('Origin', 'https://evil.example.com');

      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({
        success: false,
        code: 'CORS_ORIGIN_DENIED',
      });
      expect(typeof res.body.error).toBe('string');
    });
  });

  describe('Global error handler & request validation normalization', () => {
    function buildErrorTestApp() {
      const testApp = express();
      testApp.use(express.json({ limit: '100kb' }));

      testApp.post('/json', (req, res) => res.json({ received: req.body }));

      testApp.get('/sync-error', () => {
        throw new Error('Sensitive DB connection string leak');
      });

      testApp.get(
        '/async-error',
        asyncHandler(async () => {
          throw new Error('Internal secret failure');
        })
      );

      testApp.get('/mongoose-validation', (_req, _res, next) => {
        const validationErr = new mongoose.Error.ValidationError();
        validationErr.addError(
          'amount',
          new mongoose.Error.ValidatorError({ path: 'amount', message: 'Amount must be >= 0' })
        );
        next(validationErr);
      });

      testApp.get('/mongoose-cast', (_req, _res, next) => {
        next(new mongoose.Error.CastError('ObjectId', 'bad-id', '_id'));
      });

      testApp.get('/duplicate-key', (_req, _res, next) => {
        const err = new Error('E11000 duplicate key error');
        err.code = 11000;
        next(err);
      });

      testApp.get('/app-error', (_req, _res, next) => {
        next(new AppError('Custom bad request', 422, 'UNPROCESSABLE_ENTITY'));
      });

      testApp.use(notFoundHandler);
      testApp.use(errorHandler);
      return testApp;
    }

    it('returns 400 INVALID_JSON on malformed JSON payloads', async () => {
      const testApp = buildErrorTestApp();
      const res = await request(testApp)
        .post('/json')
        .set('Content-Type', 'application/json')
        .send('{"name": "Netflix",');

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        success: false,
        code: 'INVALID_JSON',
      });
    });

    it('normalizes Mongoose ValidationError, CastError, and duplicate key errors', async () => {
      const testApp = buildErrorTestApp();

      const valRes = await request(testApp).get('/mongoose-validation');
      expect(valRes.status).toBe(400);
      expect(valRes.body).toMatchObject({
        success: false,
        code: 'VALIDATION_ERROR',
        details: [{ field: 'amount', message: 'Amount must be >= 0' }],
      });

      const castRes = await request(testApp).get('/mongoose-cast');
      expect(castRes.status).toBe(400);
      expect(castRes.body).toMatchObject({
        success: false,
        code: 'INVALID_ID',
      });

      const dupRes = await request(testApp).get('/duplicate-key');
      expect(dupRes.status).toBe(409);
      expect(dupRes.body).toMatchObject({
        success: false,
        code: 'DUPLICATE_RESOURCE',
      });

      const appErrRes = await request(testApp).get('/app-error');
      expect(appErrRes.status).toBe(422);
      expect(appErrRes.body).toMatchObject({
        success: false,
        error: 'Custom bad request',
        code: 'UNPROCESSABLE_ENTITY',
      });
    });

    it('suppresses internal error messages and stack traces when NODE_ENV=production', async () => {
      process.env.NODE_ENV = 'production';
      const testApp = buildErrorTestApp();

      for (const route of ['/sync-error', '/async-error']) {
        const res = await request(testApp).get(route);
        expect(res.status).toBe(500);
        expect(res.body).toEqual({
          success: false,
          error: 'Internal server error',
          message: 'Internal server error',
          code: 'INTERNAL_SERVER_ERROR',
        });
        expect(res.body).not.toHaveProperty('stack');
      }
    });
  });

  describe('Rate limiting', () => {
    it('returns 429 with consistent JSON payload when Gmail or API threshold is exceeded', async () => {
      const strictTestLimiter = createRateLimiter({
        windowMs: 60_000,
        max: 2,
        skipInTest: false,
        message: 'Too many Gmail sync or auth attempts. Please try again later.',
      });

      const limitedApp = createApp({
        apiLimiter: null,
        gmailLimiter: null,
        gmailStrictLimiter: strictTestLimiter,
      });

      const res1 = await request(limitedApp).get('/api/gmail/auth');
      expect(res1.status).toBe(401);

      const res2 = await request(limitedApp).get('/api/gmail/auth');
      expect(res2.status).toBe(401);

      const res3 = await request(limitedApp).get('/api/gmail/auth');
      expect(res3.status).toBe(429);
      expect(res3.headers['retry-after']).toBeDefined();
      expect(res3.body).toMatchObject({
        success: false,
        code: 'RATE_LIMIT_EXCEEDED',
      });
      expect(typeof res3.body.error).toBe('string');
      expect(typeof res3.body.retryAfter).toBe('number');
    });

    it('does not lock out requests in NODE_ENV=test by default, and enforces limits when ENABLE_RATE_LIMIT_IN_TEST=true', async () => {
      delete process.env.ENABLE_RATE_LIMIT_IN_TEST;
      for (let i = 0; i < 15; i += 1) {
        const res = await request(app).get('/api/gmail/auth');
        expect(res.status).toBe(401);
      }

      process.env.ENABLE_RATE_LIMIT_IN_TEST = 'true';
      const envControlledLimiter = createRateLimiter({
        windowMs: 60_000,
        max: 1,
      });
      const envApp = createApp({
        apiLimiter: envControlledLimiter,
        gmailLimiter: null,
        gmailStrictLimiter: null,
      });

      const first = await request(envApp).get('/api/does-not-exist');
      expect(first.status).toBe(404);
      expect(first.body).toMatchObject({ success: false, code: 'NOT_FOUND' });

      const second = await request(envApp).get('/api/does-not-exist');
      expect(second.status).toBe(429);
      expect(second.body).toMatchObject({ success: false, code: 'RATE_LIMIT_EXCEEDED' });
    });
  });
});
