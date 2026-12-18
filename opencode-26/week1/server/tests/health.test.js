import request from 'supertest';
import express from 'express';
import mongoose from 'mongoose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import app, { createApp } from '../src/app.js';
import errorHandler from '../src/middleware/errorHandler.js';

describe('SubSentry API baseline smoke tests', () => {
  it('GET / returns 200 and health text without MongoDB', async () => {
    const res = await request(app).get('/');

    expect(res.status).toBe(200);
    expect(res.text).toBe('SubSentry API running');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('GET / accepts x-user-id and Bearer JWT headers', async () => {
    const headerRes = await request(app)
      .get('/')
      .set('x-user-id', 'test-user-123');
    expect(headerRes.status).toBe(200);

    const payload = Buffer.from(JSON.stringify({ sub: 'user_test_1' })).toString('base64url');
    const bearerRes = await request(app)
      .get('/')
      .set('Authorization', `Bearer header.${payload}.sig`);
    expect(bearerRes.status).toBe(200);
  });

  it('protected routes return 401 when unauthenticated', async () => {
    const res = await request(app).get('/api/subscriptions');

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: { code: 'UNAUTHORIZED', message: 'Authentication required.' } });
  });

  it('returns 404 for unknown routes', async () => {
    const res = await request(app).get('/api/does-not-exist');

    expect(res.status).toBe(404);
  });
});

describe('API security middleware', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('allows configured origins and rejects lookalikes, including preflights', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('CLIENT_URL', 'http://localhost:3000, https://staging.example.com/');
    const api = request(createApp());
    for (const origin of ['http://localhost:3000', 'https://staging.example.com']) {
      await api.get('/').set('Origin', origin).expect(200).expect('Access-Control-Allow-Origin', origin);
      await api.options('/api/gmail/save').set('Origin', origin).expect(204);
    }
    for (const method of ['get', 'options']) {
      const res = await api[method]('/api/gmail/auth')
        .set('Origin', 'https://staging.example.com.evil.example')
        .expect(403);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
      expect(res.body).toEqual({ success: false, error: 'Forbidden' });
    }
  });

  it.each([undefined, '', '   '])('blocks browser origins in production with CLIENT_URL=%j', async (value) => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('CLIENT_URL', value);
    const api = request(createApp());
    await api.get('/').expect(200);
    for (const method of ['get', 'options']) {
      const res = await api[method]('/').set('Origin', 'http://localhost:3000')
        .expect(403, { success: false, error: 'Forbidden' });
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    }
    const callback = await api.get('/api/gmail/callback?error=access_denied').expect(503);
    expect(callback.headers.location).toBeUndefined();
  });

  it('defaults to localhost in development', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('CLIENT_URL', undefined);
    await request(createApp()).get('/').set('Origin', 'http://localhost:3000')
      .expect(200).expect('Access-Control-Allow-Origin', 'http://localhost:3000');
  });

  it('rejects wildcard and empty origin lists at startup', () => {
    for (const value of ['*', 'https://*.example.com', ' , ']) {
      vi.stubEnv('CLIENT_URL', value);
      expect(createApp).toThrow();
    }
  });

  it('redirects Gmail callbacks to the first configured client', async () => {
    vi.stubEnv('CLIENT_URL', 'https://app.example.com/, http://localhost:3000');
    await request(createApp()).get('/api/gmail/callback?error=access_denied')
      .expect(302).expect('Location', 'https://app.example.com/settings?gmail=denied');
  });

  it('returns JSON for malformed request bodies', async () => {
    await request(app).post('/api/subscriptions').type('json').send('{')
      .expect(400, { success: false, error: 'Invalid JSON' });
  });

  it('hides sync and async error details in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const api = express();
    api.get('/sync', () => { throw new Error('private details'); });
    api.get('/async', async () => { throw new Error('private details'); });
    api.use(errorHandler);
    for (const url of ['/sync', '/async']) {
      await request(api).get(url).expect(500, { success: false, error: 'Internal Server Error' });
    }
  });

  it.each([
    { err: new mongoose.Error.ValidationError(), message: 'Validation failed' },
    { err: new mongoose.Error.CastError('ObjectId', 'invalid', '_id'), message: 'Invalid value' },
  ])('maps Mongoose $err.name to 400', async ({ err, message }) => {
    const api = express();
    api.get('/', () => { throw err; });
    api.use(errorHandler);
    await request(api).get('/').expect(400, { success: false, error: message });
  });

  it('limits Gmail before other API routes and returns consistent JSON 429s', async () => {
    vi.stubEnv('API_RATE_LIMIT_MAX', '3');
    vi.stubEnv('GMAIL_RATE_LIMIT_MAX', '1');
    const api = request(createApp());
    await api.get('/api/gmail/auth').expect(401);
    const gmail = await api.post('/api/gmail/save').expect(429);
    expect(gmail.body).toEqual({ success: false, error: expect.any(String) });
    expect(gmail.headers['retry-after']).toBeDefined();
    await api.get('/api/subscriptions').expect(401);
    await api.get('/api/alerts/rules').expect(429, gmail.body);
    await api.get('/').expect(200);
  });

  it.each(['development', 'test', 'production'])('uses the default Gmail policy in %s', async (env) => {
    vi.stubEnv('NODE_ENV', env);
    vi.stubEnv('GMAIL_RATE_LIMIT_MAX', undefined);
    vi.stubEnv('API_RATE_LIMIT_MAX', undefined);
    const api = request(createApp());
    for (let i = 0; i < 10; i++) await api.get('/api/gmail/auth').expect(401);
    await api.get('/api/gmail/auth').expect(env === 'production' ? 429 : 401);
  });
});
