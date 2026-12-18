import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../src/app.js';
import { errorHandler, forwardAsyncErrors, notFoundHandler } from '../src/middleware/errorHandler.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

/** A small app with routes that fail in different ways, behind the real error middleware. */
const failingApp = () => {
  const router = express.Router();
  router.get('/sync-throw', () => {
    throw new Error('database password is hunter2');
  });
  router.get('/async-reject', async () => {
    throw new Error('async boom');
  });
  router.get('/validation', async () => {
    const Model = mongoose.models.HardeningTest ?? mongoose.model('HardeningTest', new mongoose.Schema({ name: { type: String, required: true } }));
    await new Model({}).validate();
  });
  router.get('/cast', async () => {
    throw new mongoose.Error.CastError('ObjectId', 'not-an-id', '_id');
  });
  router.get('/forbidden', (_req, _res, next) => {
    next(Object.assign(new Error('You cannot do that.'), { status: 403 }));
  });

  const testApp = express();
  testApp.use(express.json());
  testApp.post('/echo', (req, res) => res.json(req.body));
  testApp.use(forwardAsyncErrors(router));
  testApp.use(notFoundHandler);
  testApp.use(errorHandler);
  return testApp;
};

describe('global error handler', () => {
  it('turns a thrown error into JSON and hides the stack in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await request(failingApp()).get('/sync-throw');

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      success: false,
      error: { code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again later.' },
    });
    expect(JSON.stringify(res.body)).not.toContain('hunter2');
  });

  it('catches rejected promises from async handlers instead of hanging', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await request(failingApp()).get('/async-reject');

    expect(res.status).toBe(500);
    expect(res.body.success).toBe(false);
    expect(res.body.error.message).toBe('async boom');
    expect(res.body.error.stack).toBeDefined(); // visible outside production only
  });

  it('returns 400 with the failing fields for Mongoose validation errors', async () => {
    const res = await request(failingApp()).get('/validation');

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.fields).toEqual([expect.objectContaining({ field: 'name' })]);
  });

  it('returns 400 for invalid ids (Mongoose cast errors)', async () => {
    const res = await request(failingApp()).get('/cast');

    expect(res.status).toBe(400);
    expect(res.body.error).toEqual({ code: 'INVALID_ID', message: 'Invalid value for _id.' });
  });

  it('keeps the status and message of client errors', async () => {
    const res = await request(failingApp()).get('/forbidden');

    expect(res.status).toBe(403);
    expect(res.body.error.message).toBe('You cannot do that.');
  });

  it('returns 400 for a malformed JSON body', async () => {
    const res = await request(failingApp())
      .post('/echo')
      .set('Content-Type', 'application/json')
      .send('{"broken":');

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_JSON');
  });

  it('answers unknown API routes with JSON', async () => {
    const res = await request(app).get('/api/does-not-exist');

    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      success: false,
      error: { code: 'NOT_FOUND', message: 'Route GET /api/does-not-exist not found.' },
    });
  });
});

describe('CORS allowlist', () => {
  it('allows every origin listed in CLIENT_URL', async () => {
    vi.stubEnv('CLIENT_URL', 'http://localhost:3000, https://staging.subsentry.app/');

    for (const origin of ['http://localhost:3000', 'https://staging.subsentry.app']) {
      const res = await request(app).get('/').set('Origin', origin);
      expect(res.status).toBe(200);
      expect(res.headers['access-control-allow-origin']).toBe(origin);
    }
  });

  it('rejects an origin that is not listed', async () => {
    vi.stubEnv('CLIENT_URL', 'http://localhost:3000');

    const res = await request(app).get('/').set('Origin', 'https://evil.example');

    expect(res.status).toBe(403);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.body).toEqual({
      success: false,
      error: { code: 'CORS_FORBIDDEN', message: 'This origin is not allowed.' },
    });
  });

  it('still serves requests without an Origin header (server-to-server, curl)', async () => {
    vi.stubEnv('CLIENT_URL', 'http://localhost:3000');

    const res = await request(app).get('/');

    expect(res.status).toBe(200);
  });

  it('allows no browser origin in production when CLIENT_URL is not set', async () => {
    vi.stubEnv('CLIENT_URL', '');
    vi.stubEnv('NODE_ENV', 'production');

    const res = await request(app).get('/').set('Origin', 'https://anywhere.example');

    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('security headers', () => {
  it('sets Helmet headers and hides X-Powered-By', async () => {
    const res = await request(app).get('/');

    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toBeDefined();
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

describe('rate limiting', () => {
  it('does not limit test suites by default', async () => {
    vi.stubEnv('RATE_LIMIT_GMAIL_AUTH_MAX', '1');

    for (let i = 0; i < 3; i += 1) {
      const res = await request(app).get('/api/gmail/auth');
      expect(res.status).not.toBe(429);
    }
  });

  it('returns 429 with a JSON body once the Gmail auth limit is exceeded', async () => {
    vi.stubEnv('RATE_LIMIT_IN_TESTS', 'true');
    vi.stubEnv('RATE_LIMIT_GMAIL_AUTH_MAX', '2');

    const statuses = [];
    let last;
    for (let i = 0; i < 3; i += 1) {
      last = await request(app).get('/api/gmail/auth');
      statuses.push(last.status);
    }

    expect(statuses.slice(0, 2)).not.toContain(429);
    expect(statuses[2]).toBe(429);
    expect(last.body).toEqual({
      success: false,
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many Gmail connection attempts. Please wait before trying again.',
      },
    });
    expect(last.headers.ratelimit).toBeDefined();
  });

  it('limits Gmail scans separately from the rest of the API', async () => {
    vi.stubEnv('RATE_LIMIT_IN_TESTS', 'true');
    vi.stubEnv('RATE_LIMIT_GMAIL_SCAN_MAX', '1');

    await request(app).post('/api/gmail/save');
    const blocked = await request(app).post('/api/gmail/save');
    const otherRoute = await request(app).get('/api/subscriptions');

    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('RATE_LIMITED');
    expect(otherRoute.status).not.toBe(429);
  });
});
