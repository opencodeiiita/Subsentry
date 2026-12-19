import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { MongoMemoryServer } from 'mongodb-memory-server-core';
import mongoose from 'mongoose';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { OAuthState } from '../src/models/OAuthState.js';
import { GmailToken } from '../src/models/GmailToken.js';
import { exchangeCodeForTokens } from '../src/config/gmail.config.js';

vi.mock('../src/config/gmail.config.js', async (original) => ({
  ...(await original()),
  generateAuthUrl: vi.fn((state) => `https://accounts.example/?state=${state}`),
  exchangeCodeForTokens: vi.fn(async () => ({ access_token: 'access', refresh_token: 'refresh' })),
  getUserEmail: vi.fn(async () => 'test@example.com'),
  encryptToken: vi.fn((token) => `encrypted-${token}`),
}));

vi.mock('@clerk/backend', () => ({ verifyToken: async () => ({ sub: 'user-1' }) }));

function makeApp() {
  const app = createApp();
  app.locals.clientUrl = 'https://client.example';
  return app;
}

describe('Gmail OAuth state integration', () => {
  let mongo;
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create({
      instance: { args: ['--setParameter', 'ttlMonitorSleepSecs=1'] },
    });
    await mongoose.connect(mongo.getUri());
    await Promise.all([OAuthState.init(), GmailToken.init()]);
  }, 300000);

  beforeEach(async () => {
    await OAuthState.deleteMany({});
    await GmailToken.deleteMany({});
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongo?.stop();
  });

  const initiate = async (app) => {
    const response = await request(app).get('/api/gmail/auth').set('Authorization', 'Bearer test');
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
    expect(indexes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: { state: 1 }, unique: true }),
        expect.objectContaining({ key: { expiresAt: 1 }, expireAfterSeconds: 0 }),
      ]),
    );
  });

  it('consumes one state only once under concurrent callbacks', async () => {
    const app = makeApp();
    const state = await initiate(app);
    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        request(app).get('/api/gmail/callback').query({ state, code: 'code' }),
      ),
    );
    expect(
      responses.filter(
        (r) => r.headers.location === 'https://client.example/settings?gmail=success',
      ),
    ).toHaveLength(1);
    expect(
      responses.filter(
        (r) =>
          r.headers.location ===
          'https://client.example/settings?gmail=error&message=invalid_state',
      ),
    ).toHaveLength(9);
    expect(exchangeCodeForTokens).toHaveBeenCalledTimes(1);
    expect(await OAuthState.findOne({ state })).toBeNull();
    expect(await GmailToken.countDocuments({ userId: 'user-1' })).toBe(1);
  });

  it.each([
    '/api/gmail/callback?code=x',
    '/api/gmail/callback?code=x&state=',
    '/api/gmail/callback?code=x&state=unknown',
    '/api/gmail/callback?code=x&state=a&state=b',
  ])('rejects invalid state: %s', async (path) => {
    const lookup = vi.spyOn(OAuthState, 'findOneAndDelete');
    const response = await request(makeApp()).get(path);
    expect(lookup).not.toHaveBeenCalled();
    expect(response.status).toBe(302);
    expect(response.headers.location).toBe(
      'https://client.example/settings?gmail=error&message=invalid_state',
    );
    expect(exchangeCodeForTokens).not.toHaveBeenCalled();
  });

  it('rejects expired state even before TTL cleanup', async () => {
    const app = makeApp();
    const state = await initiate(app);
    // Advance only the application clock so MongoDB still holds the record.
    const { expiresAt } = await OAuthState.findOne({ state });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(expiresAt);
    let response;
    try {
      response = await request(app).get('/api/gmail/callback').query({ state, code: 'code' });
    } finally {
      vi.useRealTimers();
    }
    expect(await OAuthState.exists({ state })).toBeTruthy();
    expect(response.headers.location).toBe(
      'https://client.example/settings?gmail=error&message=invalid_state',
    );
    expect(exchangeCodeForTokens).not.toHaveBeenCalled();
  });

  it('consumes valid state on denial and rejects its replay', async () => {
    const app = makeApp();
    const state = await initiate(app);
    const denied = await request(app)
      .get('/api/gmail/callback')
      .query({ state, error: 'access_denied' });
    expect(denied.headers.location).toBe('https://client.example/settings?gmail=denied');
    const replay = await request(app).get('/api/gmail/callback').query({ state, code: 'code' });
    expect(replay.headers.location).toBe(
      'https://client.example/settings?gmail=error&message=invalid_state',
    );
    expect(exchangeCodeForTokens).not.toHaveBeenCalled();
  });

  it('completes sign-in after the issuing process exits and rejects replay', async () => {
    const fixture = fileURLToPath(new URL('./oauth-process.fixture.js', import.meta.url));
    const { stdout: state } = await promisify(execFile)(process.execPath, [fixture], {
      env: {
        ...process.env,
        TEST_MONGO_URI: mongo.getUri(),
        GOOGLE_CLIENT_ID: 'test-client',
        GOOGLE_CLIENT_SECRET: 'test-secret',
      },
    });
    expect(state).toMatch(/^[a-f0-9]{64}$/);
    const app = makeApp();
    const callback = () => request(app).get('/api/gmail/callback').query({ state, code: 'code' });
    expect((await callback()).headers.location).toBe(
      'https://client.example/settings?gmail=success',
    );
    expect(await GmailToken.findOne({ userId: 'restart-user' })).toBeTruthy();
    expect((await callback()).headers.location).toBe(
      'https://client.example/settings?gmail=error&message=invalid_state',
    );
    expect(exchangeCodeForTokens).toHaveBeenCalledTimes(1);
  }, 30000);

  it('consumes valid state even when the authorization code is missing', async () => {
    const app = makeApp();
    const state = await initiate(app);
    const response = await request(app).get('/api/gmail/callback').query({ state });
    expect(response.headers.location).toBe(
      'https://client.example/settings?gmail=error&message=missing_params',
    );
    expect(await OAuthState.findOne({ state })).toBeNull();
    const replay = await request(app).get('/api/gmail/callback').query({ state, code: 'code' });
    expect(replay.headers.location).toBe(
      'https://client.example/settings?gmail=error&message=invalid_state',
    );
    expect(exchangeCodeForTokens).not.toHaveBeenCalled();
  });

  it('fails closed when no client URL is configured', async () => {
    const app = makeApp();
    app.locals.clientUrl = undefined;
    const auth = await request(app).get('/api/gmail/auth').set('Authorization', 'Bearer test');
    const callback = await request(app)
      .get('/api/gmail/callback')
      .query({ state: 'state', code: 'code' });
    expect(auth.status).toBe(503);
    expect(callback.status).toBe(503);
    expect(callback.headers.location).toBeUndefined();
    expect(await OAuthState.countDocuments()).toBe(0);
    expect(exchangeCodeForTokens).not.toHaveBeenCalled();
  });

  it('does not exchange a code if state storage fails', async () => {
    const state = await initiate(makeApp());
    const spy = vi
      .spyOn(OAuthState, 'findOneAndDelete')
      .mockRejectedValueOnce(new Error('database unavailable'));
    const response = await request(makeApp())
      .get('/api/gmail/callback')
      .query({ state, code: 'code' });
    spy.mockRestore();
    expect(response.headers.location).toBe(
      'https://client.example/settings?gmail=error&message=callback_failed',
    );
    expect(exchangeCodeForTokens).not.toHaveBeenCalled();
  });

  it('rejects unauthenticated initiation', async () => {
    await request(makeApp()).get('/api/gmail/auth').expect(401);
    expect(await OAuthState.countDocuments()).toBe(0);
  });

  it('lets MongoDB clean up expired states', async () => {
    const state = await initiate(makeApp());
    await OAuthState.updateOne({ state }, { expiresAt: new Date(0) });
    await vi.waitFor(
      async () => {
        expect(await OAuthState.exists({ state })).toBeNull();
      },
      { timeout: 12000, interval: 200 },
    );
  }, 15000);

  it('rejects unknown but well-formed states', async () => {
    const response = await request(makeApp())
      .get('/api/gmail/callback')
      .query({ state: 'a'.repeat(64), code: 'code' });
    expect(response.headers.location).toBe(
      'https://client.example/settings?gmail=error&message=invalid_state',
    );
    expect(exchangeCodeForTokens).not.toHaveBeenCalled();
  });

  it('keeps redirects on the configured origin for success and replay', async () => {
    vi.stubEnv('CLIENT_URL', 'https://client.example/path?x=1,https://second.example');
    try {
      const app = createApp();
      const state = await initiate(app);
      const callback = () =>
        request(app)
          .get('/api/gmail/callback')
          .query({
            state,
            code: 'code',
            redirect_uri: 'https://other.example',
            next: '//other.example',
          });
      expect((await callback()).headers.location).toBe(
        'https://client.example/settings?gmail=success',
      );
      expect((await callback()).headers.location).toBe(
        'https://client.example/settings?gmail=error&message=invalid_state',
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['file:///tmp', '//other.example', 'https://user@client.example'])(
    'refuses invalid client URL %s',
    async (value) => {
      const app = makeApp();
      app.locals.clientUrl = value;
      await request(app).get('/api/gmail/auth').set('Authorization', 'Bearer test').expect(503);
      const response = await request(app).get('/api/gmail/callback').expect(503);
      expect(response.headers.location).toBeUndefined();
      expect(await OAuthState.countDocuments()).toBe(0);
    },
  );

  it('returns no authorization URL if the initial write fails', async () => {
    vi.spyOn(OAuthState, 'create').mockRejectedValueOnce(new Error('database unavailable'));
    const response = await request(makeApp())
      .get('/api/gmail/auth')
      .set('Authorization', 'Bearer test')
      .expect(500);
    expect(response.body.authUrl).toBeUndefined();
    expect(await OAuthState.countDocuments()).toBe(0);
  });

  it('blocks replay if saving the Gmail tokens fails', async () => {
    const app = makeApp();
    const state = await initiate(app);
    vi.spyOn(GmailToken, 'findOneAndUpdate').mockRejectedValueOnce(new Error('write failed'));
    const callback = () => request(app).get('/api/gmail/callback').query({ state, code: 'code' });
    expect((await callback()).headers.location).toBe(
      'https://client.example/settings?gmail=error&message=callback_failed',
    );
    expect((await callback()).headers.location).toBe(
      'https://client.example/settings?gmail=error&message=invalid_state',
    );
    expect(exchangeCodeForTokens).toHaveBeenCalledTimes(1);
    expect(await GmailToken.countDocuments()).toBe(0);
  });

  it.each(['callback_failed', 'token_exchange_failed'])(
    'blocks replay after %s',
    async (message) => {
      const app = makeApp();
      const state = await initiate(app);
      if (message === 'callback_failed') {
        exchangeCodeForTokens.mockRejectedValueOnce(new Error('provider unavailable'));
      } else {
        exchangeCodeForTokens.mockResolvedValueOnce({});
      }
      const callback = () => request(app).get('/api/gmail/callback').query({ state, code: 'code' });
      expect((await callback()).headers.location).toBe(
        'https://client.example/settings?gmail=error&message=' + message,
      );
      expect((await callback()).headers.location).toBe(
        'https://client.example/settings?gmail=error&message=invalid_state',
      );
      expect(exchangeCodeForTokens).toHaveBeenCalledTimes(1);
      expect(await GmailToken.countDocuments()).toBe(0);
    },
  );
});
