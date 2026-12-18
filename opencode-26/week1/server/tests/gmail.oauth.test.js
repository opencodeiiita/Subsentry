import express from 'express';
import request from 'supertest';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const mockExchangeCodeForTokens = vi.fn();
const mockGetUserEmail = vi.fn();
let stateCounter = 0;

vi.mock('../src/config/gmail.config.js', () => ({
  generateState: () => `durable_state_${++stateCounter}`,
  generateAuthUrl: (state) => `https://accounts.google.com/o/oauth2/v2/auth?state=${encodeURIComponent(state)}`,
  exchangeCodeForTokens: (...args) => mockExchangeCodeForTokens(...args),
  getUserEmail: (...args) => mockGetUserEmail(...args),
  refreshAccessToken: vi.fn(),
  encryptToken: (value) => `v2:mock:${value}`,
  decryptToken: (value) => value.replace('v2:mock:', ''),
}));

import gmailRoutes from '../src/routes/gmail.routes.js';
import { GmailToken } from '../src/models/GmailToken.js';
import { OAuthState, OAUTH_STATE_TTL_MS } from '../src/models/OAuthState.js';

function createOAuthApp({ userId = 'user_123', clientUrl } = {}) {
  const app = express();
  app.use(express.json());
  if (clientUrl !== undefined) {
    app.locals.clientUrl = clientUrl;
  }
  app.use((req, _res, next) => {
    if (userId) req.user = { id: userId };
    next();
  });
  app.use('/api/gmail', gmailRoutes);
  return app;
}

describe('Durable Gmail OAuth State Store (#485)', () => {
  const persistedStates = new Map();
  const originalClientUrl = process.env.CLIENT_URL;
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    persistedStates.clear();
    stateCounter = 0;
    process.env.CLIENT_URL = 'https://app.subsentry.example/ignored-path';
    process.env.NODE_ENV = 'test';

    mockExchangeCodeForTokens.mockReset().mockResolvedValue({
      access_token: 'access_tok',
      refresh_token: 'refresh_tok',
      expiry_date: 3600 * 1000,
    });
    mockGetUserEmail.mockReset().mockResolvedValue('user@example.com');

    vi.spyOn(OAuthState, 'create').mockImplementation(async (doc) => {
      if (persistedStates.has(doc.state)) {
        throw new Error('E11000 duplicate key error');
      }
      const saved = { ...doc };
      persistedStates.set(doc.state, saved);
      return saved;
    });

    vi.spyOn(OAuthState, 'findOneAndDelete').mockImplementation(async (query) => {
      const record = persistedStates.get(query?.state);
      if (!record) return null;
      const gt = query?.expiresAt?.$gt;
      if (gt && !(record.expiresAt > gt)) return null;
      persistedStates.delete(query.state);
      return record;
    });

    vi.spyOn(GmailToken, 'findOneAndUpdate').mockResolvedValue({ userId: 'user_123' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalClientUrl === undefined) delete process.env.CLIENT_URL;
    else process.env.CLIENT_URL = originalClientUrl;
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  });

  it('defines unique state, required userId, and 10-minute MongoDB TTL index on OAuthState', () => {
    expect(OAUTH_STATE_TTL_MS).toBe(10 * 60 * 1000);
    expect(OAuthState.schema.path('state').options.unique).toBe(true);
    expect(OAuthState.schema.path('userId').options.required).toBe(true);

    const ttlIndex = OAuthState.schema
      .indexes()
      .find(([fields, opts]) => fields.expiresAt === 1 && opts?.expireAfterSeconds === 0);
    expect(ttlIndex).toBeTruthy();
  });

  it('persists OAuth state across server restarts and completes callback once', async () => {
    const serverBeforeRestart = createOAuthApp({ userId: 'user_restart' });
    const authRes = await request(serverBeforeRestart).get('/api/gmail/auth');
    expect(authRes.status).toBe(200);

    const issuedState = new URL(authRes.body.authUrl).searchParams.get('state');
    expect(persistedStates.has(issuedState)).toBe(true);

    // Fresh app instance simulates callback landing after process restart
    const serverAfterRestart = createOAuthApp({ userId: null });
    const cbRes = await request(serverAfterRestart).get(`/api/gmail/callback?code=ok_code&state=${issuedState}`);

    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.location).toBe('https://app.subsentry.example/settings?gmail=success');
    expect(persistedStates.has(issuedState)).toBe(false);
    expect(GmailToken.findOneAndUpdate).toHaveBeenCalledWith(
      { userId: 'user_restart' },
      expect.objectContaining({ userId: 'user_restart', email: 'user@example.com' }),
      { upsert: true, new: true }
    );
  });

  it('rejects replayed state and allows strictly one winner for concurrent callbacks', async () => {
    const app = createOAuthApp({ userId: 'user_race' });
    const { body } = await request(app).get('/api/gmail/auth');
    const state = new URL(body.authUrl).searchParams.get('state');

    const [first, second] = await Promise.all([
      request(app).get(`/api/gmail/callback?code=c1&state=${state}`),
      request(app).get(`/api/gmail/callback?code=c2&state=${state}`),
    ]);

    const locations = [first.headers.location, second.headers.location].sort();
    expect(locations).toEqual([
      'https://app.subsentry.example/settings?gmail=error&message=invalid_state',
      'https://app.subsentry.example/settings?gmail=success',
    ]);
    expect(mockExchangeCodeForTokens).toHaveBeenCalledTimes(1);

    const replay = await request(app).get(`/api/gmail/callback?code=c3&state=${state}`);
    expect(replay.headers.location).toBe(
      'https://app.subsentry.example/settings?gmail=error&message=invalid_state'
    );
  });

  it('rejects expired, missing, and non-string state params and blocks open redirects', async () => {
    const app = createOAuthApp({ userId: null });
    persistedStates.set('expired_state', {
      state: 'expired_state',
      userId: 'user_1',
      expiresAt: new Date(Date.now() - 1000),
    });

    for (const query of [
      'code=c1&state=expired_state',
      'code=c1',
      'code=c1&state[$ne]=1',
      'code=c1&state=unknown&redirect=https://evil.com',
    ]) {
      const res = await request(app).get(`/api/gmail/callback?${query}`);
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe(
        'https://app.subsentry.example/settings?gmail=error&message=invalid_state'
      );
      expect(new URL(res.headers.location).origin).toBe('https://app.subsentry.example');
    }
    expect(mockExchangeCodeForTokens).not.toHaveBeenCalled();

    process.env.NODE_ENV = 'production';
    process.env.CLIENT_URL = 'https://evil.com@good.example';
    const unsafeRes = await request(app).get('/api/gmail/callback?error=access_denied');
    expect(unsafeRes.status).toBe(503);
    expect(unsafeRes.headers.location).toBeUndefined();
  });
});
