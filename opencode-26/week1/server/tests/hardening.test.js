import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPrimaryClientUrl } from '../src/config/clientOrigins.js';
import { asyncHandler, errorHandler, HttpError } from '../src/middleware/errorHandler.js';
import { createRateLimiter } from '../src/middleware/rateLimiter.js';
import { Subscription } from '../src/models/Subscription.js';

// app.js reads its settings on import, so load a fresh copy for each environment.
const loadApp = async (env = {}) => {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  vi.resetModules();
  mongoose.deleteModel(/.+/); // the fresh app registers its models again
  return (await import('../src/app.js')).default;
};

beforeEach(() => vi.stubEnv('CLIENT_URL', ''));
afterEach(() => vi.unstubAllEnvs());

describe('CORS', () => {
  const CLIENT_URL = 'https://app.example.com/, http://localhost:3000';

  it('allows every origin listed in CLIENT_URL', async () => {
    const app = await loadApp({ CLIENT_URL });
    for (const origin of ['https://app.example.com', 'http://localhost:3000']) {
      const res = await request(app).get('/').set('Origin', origin);
      expect(res.status).toBe(200);
      expect(res.headers['access-control-allow-origin']).toBe(origin);
    }
  });

  it('rejects other origins, including look-alikes and preflight requests', async () => {
    const app = await loadApp({ CLIENT_URL });
    for (const origin of ['https://evil.example', 'https://app.example.com.evil.example', 'null']) {
      for (const method of ['get', 'options']) {
        const res = await request(app)[method]('/').set('Origin', origin);
        expect(res.status).toBe(403);
        expect(res.headers['access-control-allow-origin']).toBeUndefined();
        expect(res.body).toMatchObject({ success: false, error: 'Origin not allowed' });
      }
    }
  });

  it('allows requests with no Origin, such as the Google OAuth redirect', async () => {
    const app = await loadApp({ CLIENT_URL });
    expect((await request(app).get('/')).status).toBe(200);
  });

  it('rejects browser origins in production when CLIENT_URL is missing', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = await loadApp({ NODE_ENV: 'production' });
    const res = await request(app).get('/').set('Origin', 'https://app.example.com');
    expect(res.status).toBe(403);
  });

  it('refuses to start with a malformed CLIENT_URL', async () => {
    await expect(loadApp({ CLIENT_URL: 'app.example.com' })).rejects.toThrow(/invalid entry/);
  });

  it('sends OAuth redirects to the first CLIENT_URL only', () => {
    vi.stubEnv('CLIENT_URL', CLIENT_URL);
    expect(getPrimaryClientUrl()).toBe('https://app.example.com');
    vi.stubEnv('CLIENT_URL', '');
    expect(getPrimaryClientUrl()).toBe('http://localhost:3000');
  });
});

describe('security headers', () => {
  it('sets helmet headers and hides X-Powered-By', async () => {
    const res = await request(await loadApp()).get('/');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['strict-transport-security']).toBeDefined();
    expect(res.headers['content-security-policy']).toBeDefined();
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

describe('error handler', () => {
  const failWith = (error, { sync = false } = {}) => {
    const app = express();
    const handler = sync
      ? () => {
          throw error;
        }
      : asyncHandler(async () => {
          throw error;
        });
    app.get('/boom', handler);
    app.use(errorHandler);
    return request(app).get('/boom');
  };

  it.each([true, false])('hides details of an unexpected error in production (sync: %s)', async (sync) => {
    vi.stubEnv('NODE_ENV', 'production');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await failWith(new Error('mongodb://user:secret@host failed'), { sync });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      success: false,
      error: 'Internal server error',
      message: 'Internal server error',
    });
    expect(log).toHaveBeenCalled();
  });

  it('turns a Mongoose validation error into a 400 listing each field', async () => {
    const error = new Subscription({ userId: 'u', amount: 'abc', billingCycle: 'daily' }).validateSync();
    const res = await failWith(error);
    expect(res.status).toBe(400);
    expect(res.body.errors.map(({ field }) => field).sort()).toEqual([
      'amount',
      'billingCycle',
      'name',
      'renewalDate',
    ]);
    expect(res.body.errors).toContainEqual({ field: 'amount', message: 'Invalid value for amount' });
  });

  it('turns a Mongoose cast error into a 400', async () => {
    const res = await failWith(new mongoose.Error.CastError('ObjectId', 'nope', '_id'));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Invalid value for _id');
  });

  it('keeps the status and message of an expected error', async () => {
    const res = await failWith(new HttpError(409, 'Already exists'));
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('Already exists');
  });

  it('returns JSON for malformed JSON and unknown routes', async () => {
    const app = await loadApp();
    const badJson = await request(app).post('/api/subscriptions').type('json').send('{"name":');
    expect(badJson.status).toBe(400);
    expect(badJson.body.error).toBe('Request body is not valid JSON');
    const missing = await request(app).get('/nope');
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ success: false, error: 'Not found' });
  });
});

describe('rate limiting', () => {
  const on = { RATE_LIMIT_ENABLED: 'true' };

  it('returns a consistent 429 that the browser can read', async () => {
    const CLIENT_URL = 'https://app.example.com';
    const app = await loadApp({ ...on, CLIENT_URL, RATE_LIMIT_GMAIL_MAX: '2' });
    const hit = () => request(app).get('/api/gmail/auth').set('Origin', CLIENT_URL);
    expect((await hit()).status).not.toBe(429);
    expect((await hit()).status).not.toBe(429);

    const res = await hit();
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ success: false, error: expect.stringMatching(/Too many Gmail/) });
    expect(res.body.retryAfter).toBeGreaterThan(0);
    expect(res.headers['retry-after']).toBeDefined();
    expect(res.headers['access-control-allow-origin']).toBe(CLIENT_URL);
  });

  it('limits Gmail scans separately from the rest of the API', async () => {
    const app = await loadApp({ ...on, RATE_LIMIT_GMAIL_MAX: '1', RATE_LIMIT_API_MAX: '4' });
    const status = async (path) => (await request(app).get(path)).status;
    await status('/api/gmail/emails');
    expect(await status('/api/gmail/emails')).toBe(429);
    expect(await status('/api/gmail/status')).not.toBe(429);
    expect(await status('/api/subscriptions')).toBe(401);
    expect(await status('/api/subscriptions')).toBe(429);
    expect(await status('/')).toBe(200);
  });

  it('counts signed-in users separately on the same IP', async () => {
    vi.stubEnv('RATE_LIMIT_ENABLED', 'true');
    const app = express();
    app.use((req, _res, next) => {
      req.user = { id: req.get('test-user') };
      next();
    });
    app.use(createRateLimiter({ limit: 1, message: 'Slow down' }));
    app.get('/', (_req, res) => res.send('ok'));
    const as = async (user) => (await request(app).get('/').set('test-user', user)).status;
    expect(await as('alice')).toBe(200);
    expect(await as('alice')).toBe(429);
    expect(await as('bob')).toBe(200);
  });

  it('is off in tests by default', async () => {
    const app = await loadApp({ RATE_LIMIT_API_MAX: '1' });
    for (let i = 0; i < 3; i += 1) {
      expect((await request(app).get('/api/subscriptions')).status).toBe(401);
    }
  });
});
