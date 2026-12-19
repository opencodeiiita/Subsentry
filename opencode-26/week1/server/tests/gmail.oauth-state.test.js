import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { OAuthState } from '../src/models/OAuthState.js';
import { GmailToken } from '../src/models/GmailToken.js';
import { initiateAuth, handleCallback } from '../src/controllers/gmail.controller.js';
import { exchangeCodeForTokens } from '../src/config/gmail.config.js';

vi.mock('../src/config/gmail.config.js', async (original) => ({
  ...(await original()),
  generateAuthUrl: vi.fn((state) => `https://accounts.example/?state=${state}`),
  exchangeCodeForTokens: vi.fn(async () => ({ access_token: 'access', refresh_token: 'refresh' })),
  getUserEmail: vi.fn(async () => 'test@example.com'),
  encryptToken: vi.fn((token) => `encrypted-${token}`),
}));
const makeApp = () => {
  const app = express();
  app.locals.clientUrl = 'https://client.example';
  app.get('/auth', (req, res, next) => { req.user = { id: 'user-1' }; next(); }, initiateAuth);
  app.get('/callback', handleCallback);
  return app;
};

describe.skipIf(!process.env.TEST_MONGO_URI)('Gmail OAuth state integration', () => {
  let mongoUri;
  beforeAll(async () => {
    const url = new URL(process.env.TEST_MONGO_URI);
    url.pathname = `/subsentry_oauth_test_${randomUUID().replaceAll('-', '')}`;
    mongoUri = url.toString();
    await mongoose.connect(mongoUri);
    await Promise.all([OAuthState.init(), GmailToken.init()]);
  }, 120000);
  beforeEach(async () => {
    await OAuthState.deleteMany({});
    await GmailToken.deleteMany({});
    vi.clearAllMocks();
  });
  afterAll(async () => {
    if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  const initiate = async (app) => {
    const response = await request(app).get('/auth');
    expect(response.status).toBe(200);
    return new URL(response.body.authUrl).searchParams.get('state');
  };

  it('stores a ten-minute state with unique and TTL indexes', async () => {
    const before = Date.now();
    const state = await initiate(makeApp());
    const after = Date.now();
    const record = await OAuthState.findOne({ state }).lean();
    expect(record.userId).toBe('user-1');
    expect(record.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 600000);
    expect(record.expiresAt.getTime()).toBeLessThanOrEqual(after + 600000);
    const indexes = await OAuthState.collection.indexes();
    expect(indexes).toEqual(expect.arrayContaining([expect.objectContaining({ key: { state: 1 }, unique: true }), expect.objectContaining({ key: { expiresAt: 1 }, expireAfterSeconds: 0 })]));
  });
  it('consumes one state only once under concurrent callbacks', async () => {
    const app = makeApp();
    const state = await initiate(app);
    const responses = await Promise.all(Array.from({ length: 10 }, () => request(app).get('/callback').query({ state, code: 'code' })));
    expect(responses.filter((r) => r.headers.location === 'https://client.example/settings?gmail=success')).toHaveLength(1);
    expect(responses.filter((r) => r.headers.location === 'https://client.example/settings?gmail=error&message=invalid_state')).toHaveLength(9);
    expect(exchangeCodeForTokens).toHaveBeenCalledTimes(1);
    expect(await OAuthState.findOne({ state })).toBeNull();
    expect(await GmailToken.countDocuments({ userId: 'user-1' })).toBe(1);
  });
  it.each(['/callback?code=x', '/callback?code=x&state=', '/callback?code=x&state=unknown', '/callback?code=x&state=a&state=b'])('rejects invalid state: %s', async (path) => {
    const response = await request(makeApp()).get(path);
    expect(response.status).toBe(302);
    expect(response.headers.location).toBe('https://client.example/settings?gmail=error&message=invalid_state');
    expect(exchangeCodeForTokens).not.toHaveBeenCalled();
  });
  it('rejects expired state even before TTL cleanup', async () => {
    const app = makeApp();
    const state = await initiate(app);
    await OAuthState.updateOne({ state }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await OAuthState.findOne({ state })).not.toBeNull();
    const response = await request(app).get('/callback').query({ state, code: 'code' });
    expect(response.headers.location).toBe('https://client.example/settings?gmail=error&message=invalid_state');
    expect(exchangeCodeForTokens).not.toHaveBeenCalled();
  });
  it('consumes valid state on denial and rejects its replay', async () => {
    const app = makeApp();
    const state = await initiate(app);
    const denied = await request(app).get('/callback').query({ state, error: 'access_denied' });
    expect(denied.headers.location).toBe('https://client.example/settings?gmail=denied');
    const replay = await request(app).get('/callback').query({ state, code: 'code' });
    expect(replay.headers.location).toBe('https://client.example/settings?gmail=error&message=invalid_state');
    expect(exchangeCodeForTokens).not.toHaveBeenCalled();
  });

  it('consumes state after the initiating process exits', async () => {
    const run = async (...args) => {
      const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL('./oauth-process.fixture.js', import.meta.url)), ...args], { env: { ...process.env, TEST_MONGO_URI: mongoUri, GOOGLE_CLIENT_ID: 'test-client', GOOGLE_CLIENT_SECRET: 'test-secret' } });
      return JSON.parse(stdout);
    };
    const initiated = await run('init');
    expect(initiated.status).toBe(200);
    const state = new URL(initiated.body.authUrl).searchParams.get('state');
    expect(state).toBeTruthy();
    const callback = await run('callback', state);
    expect(callback).toEqual({ status: 302, location: 'https://client.example/settings?gmail=denied' });
    expect(await OAuthState.findOne({ state })).toBeNull();
    const replay = await run('callback', state);
    expect(replay).toEqual({ status: 302, location: 'https://client.example/settings?gmail=error&message=invalid_state' });
  }, 30000);

  it('consumes valid state even when the authorization code is missing', async () => {
    const app = makeApp();
    const state = await initiate(app);
    const response = await request(app).get('/callback').query({ state });
    expect(response.headers.location).toBe('https://client.example/settings?gmail=error&message=missing_params');
    expect(await OAuthState.findOne({ state })).toBeNull();
    const replay = await request(app).get('/callback').query({ state, code: 'code' });
    expect(replay.headers.location).toBe('https://client.example/settings?gmail=error&message=invalid_state');
    expect(exchangeCodeForTokens).not.toHaveBeenCalled();
  });

  it('fails closed when no client URL is configured', async () => {
    const app = makeApp();
    app.locals.clientUrl = undefined;
    const auth = await request(app).get('/auth');
    const callback = await request(app).get('/callback').query({ state: 'state', code: 'code' });
    expect(auth.status).toBe(503);
    expect(callback.status).toBe(503);
    expect(callback.headers.location).toBeUndefined();
    expect(await OAuthState.countDocuments()).toBe(0);
    expect(exchangeCodeForTokens).not.toHaveBeenCalled();
  });

  it('does not exchange a code if state storage fails', async () => {
    const state = await initiate(makeApp());
    const spy = vi.spyOn(OAuthState, 'findOneAndDelete').mockRejectedValueOnce(new Error('database unavailable'));
    const response = await request(makeApp()).get('/callback').query({ state, code: 'code' });
    spy.mockRestore();
    expect(response.headers.location).toBe('https://client.example/settings?gmail=error&message=callback_failed');
    expect(exchangeCodeForTokens).not.toHaveBeenCalled();
  });
});