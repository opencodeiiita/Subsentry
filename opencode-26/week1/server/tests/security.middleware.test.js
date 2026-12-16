import express from 'express';
import request from 'supertest';
import cors from 'cors';
import mongoose from 'mongoose';
import { afterEach, describe, expect, it } from 'vitest';
import app, { buildCorsOptions, parseAllowedOrigins } from '../src/app.js';
import { errorHandler, notFoundHandler } from '../src/middleware/errorHandler.js';
import { createRateLimiter, isRateLimitEnabled } from '../src/middleware/rateLimiter.js';

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

const buildErrorApp = () => {
  const testApp = express();
  testApp.use(express.json());

  testApp.get('/sync-error', () => {
    throw new Error('sync boom');
  });
  testApp.get('/async-error', async () => {
    await Promise.resolve();
    throw new Error('async boom');
  });
  testApp.get('/validation-error', () => {
    const Model = mongoose.model(
      `Tmp${Math.random().toString(36).slice(2)}`,
      new mongoose.Schema({ name: { type: String, required: true } })
    );
    const doc = new Model({});
    throw doc.validateSync();
  });
  testApp.get('/cast-error', () => {
    throw new mongoose.Error.CastError('ObjectId', 'not-an-id', '_id');
  });
  testApp.get('/forbidden', () => {
    const err = new Error('You cannot do that');
    err.status = 403;
    throw err;
  });
  testApp.post('/json', (req, res) => res.json(req.body));

  testApp.use(notFoundHandler);
  testApp.use(errorHandler);
  return testApp;
};

describe('Security middleware (#450)', () => {
  describe('CORS allow-list from CLIENT_URL', () => {
    it('parses comma-separated origins and trims spaces/trailing slashes', () => {
      expect(parseAllowedOrigins(' http://localhost:3000/ , https://staging.subsentry.app ')).toEqual([
        'http://localhost:3000',
        'https://staging.subsentry.app',
      ]);
      expect(parseAllowedOrigins('')).toEqual([]);
    });

    const corsApp = (origins) => {
      const testApp = express();
      testApp.use(cors(buildCorsOptions(origins)));
      testApp.get('/', (_req, res) => res.send('ok'));
      return testApp;
    };

    it('allows a configured origin', async () => {
      const res = await request(corsApp(['http://localhost:3000', 'https://staging.subsentry.app']))
        .get('/')
        .set('Origin', 'https://staging.subsentry.app');
      expect(res.headers['access-control-allow-origin']).toBe('https://staging.subsentry.app');
    });

    it('rejects an unauthorized origin (no CORS header is sent)', async () => {
      const res = await request(corsApp(['http://localhost:3000']))
        .get('/')
        .set('Origin', 'https://evil.example.com');
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('rejects an unauthorized origin on preflight', async () => {
      const res = await request(corsApp(['http://localhost:3000']))
        .options('/')
        .set('Origin', 'https://evil.example.com')
        .set('Access-Control-Request-Method', 'POST');
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('allows requests without an Origin header (curl, server-to-server)', async () => {
      const res = await request(corsApp(['http://localhost:3000'])).get('/');
      expect(res.status).toBe(200);
    });

    it('falls back to allowing all origins when CLIENT_URL is not set', () => {
      expect(buildCorsOptions([])).toEqual({ origin: '*' });
    });
  });

  describe('helmet security headers', () => {
    it('sets standard security headers and hides x-powered-by', async () => {
      const res = await request(app).get('/');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBeDefined();
      expect(res.headers['x-powered-by']).toBeUndefined();
    });
  });

  describe('global error handler', () => {
    it('returns structured JSON for a sync route error', async () => {
      const res = await request(buildErrorApp()).get('/sync-error');
      expect(res.status).toBe(500);
      expect(res.body).toMatchObject({ success: false });
    });

    it('catches async route errors too', async () => {
      const res = await request(buildErrorApp()).get('/async-error');
      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
    });

    it('does not leak stack traces or internal messages in production', async () => {
      process.env.NODE_ENV = 'production';
      const res = await request(buildErrorApp()).get('/async-error');
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ success: false, error: 'Internal server error' });
    });

    it('includes the stack outside production for debugging', async () => {
      process.env.NODE_ENV = 'development';
      const res = await request(buildErrorApp()).get('/sync-error');
      expect(res.body.error).toBe('sync boom');
      expect(res.body.stack).toContain('sync boom');
    });

    it('turns a Mongoose ValidationError into a 400 with field details', async () => {
      const res = await request(buildErrorApp()).get('/validation-error');
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Validation failed');
      expect(res.body.details).toEqual([expect.objectContaining({ field: 'name' })]);
    });

    it('turns a Mongoose CastError into a 400', async () => {
      const res = await request(buildErrorApp()).get('/cast-error');
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Invalid value for _id');
    });

    it('turns malformed JSON into a 400', async () => {
      const res = await request(buildErrorApp())
        .post('/json')
        .set('Content-Type', 'application/json')
        .send('{"broken":');
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Malformed JSON in request body');
    });

    it('keeps explicit 4xx statuses and their messages', async () => {
      process.env.NODE_ENV = 'production';
      const res = await request(buildErrorApp()).get('/forbidden');
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ success: false, error: 'You cannot do that' });
    });

    it('returns JSON 404 for unknown routes', async () => {
      const res = await request(app).get('/api/does-not-exist');
      expect(res.status).toBe(404);
      expect(res.body.success).toBe(false);
    });
  });

  describe('rate limiting', () => {
    const limitedApp = (limit) => {
      const testApp = express();
      testApp.use(createRateLimiter({ windowMs: 60_000, limit, enabled: true }));
      testApp.get('/', (_req, res) => res.json({ ok: true }));
      return testApp;
    };

    it('returns 429 with a consistent JSON payload once the threshold is exceeded', async () => {
      const testApp = limitedApp(2);
      await request(testApp).get('/').expect(200);
      await request(testApp).get('/').expect(200);
      const res = await request(testApp).get('/');
      expect(res.status).toBe(429);
      expect(res.body).toEqual({
        success: false,
        error: 'Too many requests, please try again later.',
      });
      expect(res.headers['retry-after']).toBeDefined();
    });

    it('is skipped by default when NODE_ENV=test so suites are not locked out', async () => {
      process.env.NODE_ENV = 'test';
      delete process.env.RATE_LIMIT_ENABLED;
      expect(isRateLimitEnabled()).toBe(false);

      const testApp = express();
      testApp.use(createRateLimiter({ windowMs: 60_000, limit: 1 }));
      testApp.get('/', (_req, res) => res.json({ ok: true }));
      for (let i = 0; i < 5; i += 1) {
        await request(testApp).get('/').expect(200);
      }
    });

    it('can be forced on or off with RATE_LIMIT_ENABLED', () => {
      process.env.NODE_ENV = 'test';
      process.env.RATE_LIMIT_ENABLED = 'true';
      expect(isRateLimitEnabled()).toBe(true);
      process.env.NODE_ENV = 'production';
      process.env.RATE_LIMIT_ENABLED = 'false';
      expect(isRateLimitEnabled()).toBe(false);
    });

    it('does not rate-limit the real app under the test suite', async () => {
      for (let i = 0; i < 15; i += 1) {
        const res = await request(app).get('/api/gmail/auth');
        expect(res.status).not.toBe(429);
      }
    });
  });
});
