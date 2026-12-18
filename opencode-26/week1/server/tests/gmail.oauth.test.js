import crypto from 'node:crypto';
import mongoose from 'mongoose';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { decryptToken } from '../src/config/gmail.config.js';

// Only Google's network calls are faked. State generation, the auth URL and token
// encryption are the real ones.
const google = vi.hoisted(() => ({
  exchangeCodeForTokens: vi.fn(),
  getUserEmail: vi.fn(),
}));

vi.mock('../src/config/gmail.config.js', async (importOriginal) => ({
  ...(await importOriginal()),
  exchangeCodeForTokens: google.exchangeCodeForTokens,
  getUserEmail: google.getUserEmail,
}));

// Requests go through the real attachUser middleware; Clerk accepts `test-token:<userId>`.
vi.mock('@clerk/backend', () => ({
  verifyToken: async (token) => {
    if (!token.startsWith('test-token:')) throw new Error('invalid token');
    return { sub: token.slice('test-token:'.length) };
  },
}));

const CLIENT_URL = 'http://localhost:3000';
const settings = (params) => `${CLIENT_URL}/settings?${new URLSearchParams(params)}`;
const SUCCESS = settings({ gmail: 'success' });
const DENIED = settings({ gmail: 'denied' });
const INVALID_STATE = settings({ gmail: 'error', message: 'invalid_state' });
const MISSING_PARAMS = settings({ gmail: 'error', message: 'missing_params' });
const CALLBACK_FAILED = settings({ gmail: 'error', message: 'callback_failed' });

const TEN_MINUTES = 10 * 60 * 1000;
const randomState = () => crypto.randomBytes(32).toString('hex');

let mongod;
let ctx; // { app, OAuthState, GmailToken } from the current "process"

/** Loads the real app and its models, the way a fresh server process would. */
async function boot() {
  const { createApp } = await import('../src/app.js');
  const { OAuthState } = await import('../src/models/OAuthState.js');
  const { GmailToken } = await import('../src/models/GmailToken.js');
  await OAuthState.init(); // wait until MongoDB has built the indexes
  return { app: createApp(), OAuthState, GmailToken };
}

/** Starts a Gmail connection as `userId` and returns the state Google would send back. */
async function startFlow(userId, app = ctx.app) {
  const res = await request(app).get('/api/gmail/auth').set('Authorization', `Bearer test-token:${userId}`);
  expect(res.status).toBe(200);
  return new URL(res.body.authUrl).searchParams.get('state');
}

/** Calls the callback the way Google's redirect does (no session) and returns the redirect target. */
async function callback(query, app = ctx.app) {
  const res = await request(app).get(`/api/gmail/callback?${query}`);
  expect(res.status).toBe(302);
  return res.headers.location;
}

const validCallback = (state, code = 'auth-code') => callback(new URLSearchParams({ code, state }));

beforeAll(async () => {
  // Run MongoDB's TTL monitor every second instead of every minute, so expiry is observable.
  mongod = await MongoMemoryServer.create({
    instance: { args: ['--setParameter', 'ttlMonitorSleepSecs=1'] },
  });
  mongoose.set('strictQuery', false); // same as src/config/db.js in production
  await mongoose.connect(mongod.getUri());

  vi.stubEnv('CLIENT_URL', CLIENT_URL);
  vi.stubEnv('TOKEN_ENCRYPTION_KEY', crypto.randomBytes(32).toString('hex'));
  vi.stubEnv('GOOGLE_CLIENT_ID', 'test-client-id');
  ctx = await boot();
}, 120_000);

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  google.exchangeCodeForTokens.mockResolvedValue({ access_token: 'access-token', refresh_token: 'refresh-token' });
  google.getUserEmail.mockResolvedValue('person@example.com');
});

afterEach(async () => {
  await ctx.OAuthState.deleteMany({});
  await ctx.GmailToken.deleteMany({});
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await mongoose.disconnect();
  await mongod?.stop();
});

describe('OAuthState store in MongoDB', () => {
  it('has a unique index on state and a TTL index on expiresAt', async () => {
    const indexes = await ctx.OAuthState.collection.indexes();

    expect(indexes).toContainEqual(expect.objectContaining({ key: { state: 1 }, unique: true }));
    expect(indexes).toContainEqual(expect.objectContaining({ key: { expiresAt: 1 }, expireAfterSeconds: 0 }));
  });

  it('is cleaned up by MongoDB itself once a state expires', async () => {
    await ctx.OAuthState.create({ state: randomState(), userId: 'user_a', expiresAt: new Date(Date.now() - 1000) });

    await vi.waitFor(async () => {
      expect(await ctx.OAuthState.countDocuments()).toBe(0);
    }, { timeout: 5000, interval: 200 });
  });
});

describe('GET /api/gmail/auth', () => {
  it('saves a new state for the signed-in user that expires in 10 minutes', async () => {
    const before = Date.now();
    const first = await startFlow('user_a');
    const second = await startFlow('user_a');
    const after = Date.now();

    expect(first).not.toBe(second);
    const saved = await ctx.OAuthState.findOne({ state: first }).lean();
    expect(saved.userId).toBe('user_a');
    expect(saved.expiresAt.getTime()).toBeGreaterThanOrEqual(before + TEN_MINUTES);
    expect(saved.expiresAt.getTime()).toBeLessThanOrEqual(after + TEN_MINUTES);
    expect(await ctx.OAuthState.countDocuments()).toBe(2);
  });

  it('returns 401 and saves nothing without a valid session', async () => {
    await request(ctx.app).get('/api/gmail/auth').expect(401);
    await request(ctx.app).get('/api/gmail/auth').set('Authorization', 'Bearer forged').expect(401);

    expect(await ctx.OAuthState.countDocuments()).toBe(0);
  });
});

describe('GET /api/gmail/callback: valid states', () => {
  it('connects Gmail for the user who started the flow and uses the state up', async () => {
    const stateA = await startFlow('user_a');
    const stateB = await startFlow('user_b');

    expect(await validCallback(stateB, 'code-b')).toBe(SUCCESS);

    expect(google.exchangeCodeForTokens).toHaveBeenCalledWith('code-b');
    const token = await ctx.GmailToken.findOne({ userId: 'user_b' }).lean();
    expect(token.email).toBe('person@example.com');
    expect(token.refreshToken).not.toBe('refresh-token');
    expect(decryptToken(token.refreshToken)).toBe('refresh-token');
    expect(decryptToken(token.accessToken)).toBe('access-token');
    expect(await ctx.GmailToken.countDocuments({ userId: 'user_a' })).toBe(0);
    expect(await ctx.OAuthState.exists({ state: stateB })).toBeNull();
    expect(await ctx.OAuthState.exists({ state: stateA })).not.toBeNull();
  });

  it('accepts a state issued before a server restart', async () => {
    const state = await startFlow('user_a');

    // Simulate a restart: drop the connection, every compiled model and all module state
    // (where the old in-memory Map lived), then load the app again from scratch.
    await mongoose.disconnect();
    mongoose.deleteModel(/.+/);
    vi.resetModules();
    await mongoose.connect(mongod.getUri());
    ctx = await boot();

    expect(await validCallback(state)).toBe(SUCCESS);
    expect(await ctx.GmailToken.countDocuments({ userId: 'user_a' })).toBe(1);
  });

  it('accepts a state issued by another server instance', async () => {
    const state = randomState();
    await ctx.OAuthState.create({ state, userId: 'user_c', expiresAt: new Date(Date.now() + TEN_MINUTES) });

    expect(await validCallback(state)).toBe(SUCCESS);
    expect(await ctx.GmailToken.countDocuments({ userId: 'user_c' })).toBe(1);
  });
});

describe('GET /api/gmail/callback: every state works once', () => {
  it('rejects a replayed state', async () => {
    const state = await startFlow('user_a');

    expect(await validCallback(state, 'first')).toBe(SUCCESS);
    expect(await validCallback(state, 'second')).toBe(INVALID_STATE);
    expect(google.exchangeCodeForTokens).toHaveBeenCalledTimes(1);
  });

  it('lets exactly one of 10 simultaneous callbacks with the same state through', async () => {
    const state = await startFlow('user_a');

    const locations = await Promise.all(
      Array.from({ length: 10 }, (_, i) => validCallback(state, `code-${i}`))
    );

    expect(locations.filter((location) => location === SUCCESS)).toHaveLength(1);
    expect(locations.filter((location) => location === INVALID_STATE)).toHaveLength(9);
    expect(google.exchangeCodeForTokens).toHaveBeenCalledTimes(1);
    expect(await ctx.GmailToken.countDocuments()).toBe(1);
  });

  it('uses the state up even when the token exchange fails', async () => {
    const state = await startFlow('user_a');
    google.exchangeCodeForTokens.mockRejectedValueOnce(new Error('invalid_grant'));

    expect(await validCallback(state)).toBe(CALLBACK_FAILED);
    expect(await validCallback(state)).toBe(INVALID_STATE);
    expect(await ctx.GmailToken.countDocuments()).toBe(0);
  });

  it('uses the state up when the user denies access', async () => {
    const state = await startFlow('user_a');

    expect(await callback(new URLSearchParams({ error: 'access_denied', state }))).toBe(DENIED);
    expect(await validCallback(state)).toBe(INVALID_STATE);
    expect(google.exchangeCodeForTokens).not.toHaveBeenCalled();
  });
});

describe('GET /api/gmail/callback: rejected states', () => {
  it('rejects an expired state that MongoDB has not deleted yet', async () => {
    const admin = mongoose.connection.db.admin();
    await admin.command({ setParameter: 1, ttlMonitorEnabled: false });
    try {
      const state = randomState();
      await ctx.OAuthState.create({ state, userId: 'user_a', expiresAt: new Date(Date.now() - 1000) });

      expect(await validCallback(state)).toBe(INVALID_STATE);
      expect(await ctx.OAuthState.exists({ state })).not.toBeNull();
      expect(google.exchangeCodeForTokens).not.toHaveBeenCalled();
    } finally {
      await admin.command({ setParameter: 1, ttlMonitorEnabled: true });
    }
  });

  it.each([
    ['missing', () => 'code=c'],
    ['too short', () => 'code=c&state=abc123'],
    ['sent twice (an array)', (state) => `code=c&state=${state}&state=${state}`],
    ['a $ne query operator', () => 'code=c&state[$ne]=x'],
    ['a $gt query operator', () => 'code=c&state[$gt]='],
  ])('rejects a state that is %s without querying MongoDB or touching pending states', async (_, query) => {
    const state = await startFlow('user_a');
    const lookup = vi.spyOn(ctx.OAuthState, 'findOneAndDelete');

    expect(await callback(query(state))).toBe(INVALID_STATE);
    expect(lookup).not.toHaveBeenCalled();
    expect(google.exchangeCodeForTokens).not.toHaveBeenCalled();

    expect(await validCallback(state)).toBe(SUCCESS);
  });

  it('rejects a denial that carries no valid state', async () => {
    const state = await startFlow('user_a');

    expect(await callback('error=access_denied')).toBe(INVALID_STATE);
    expect(await callback(new URLSearchParams({ error: 'access_denied', state: randomState() }))).toBe(INVALID_STATE);
    expect(await validCallback(state)).toBe(SUCCESS);
  });

  it('reports a missing or blank code and uses the state up', async () => {
    const state = await startFlow('user_a');
    const other = await startFlow('user_a');

    expect(await callback(new URLSearchParams({ state }))).toBe(MISSING_PARAMS);
    expect(await validCallback(state)).toBe(INVALID_STATE);
    expect(await validCallback(other, '   ')).toBe(MISSING_PARAMS);
    expect(google.exchangeCodeForTokens).not.toHaveBeenCalled();
  });
});

describe('GET /api/gmail/callback: redirects', () => {
  it.each([
    'error=access_denied&redirect_uri=https://evil.example',
    'code=c&state=abc&next=//evil.example',
    'error=https://evil.example&code=c',
    'code=c&state=abc&message=%3Cscript%3E&gmail=success',
  ])('never builds the redirect from request data: %s', async (query) => {
    const location = new URL(await callback(query));

    expect(location.origin).toBe(CLIENT_URL);
    expect(location.pathname).toBe('/settings');
    expect([...location.searchParams.keys()].every((key) => ['gmail', 'message'].includes(key))).toBe(true);
    expect(location.href).not.toMatch(/evil|script/);
  });

  it('keeps only the origin of CLIENT_URL', async () => {
    vi.stubEnv('CLIENT_URL', 'https://user:pass@app.example.com/some/path?x=1#y');
    try {
      const { createApp } = await import('../src/app.js');

      expect(await callback('code=c', createApp())).toBe(
        'https://app.example.com/settings?gmail=error&message=invalid_state'
      );
    } finally {
      vi.stubEnv('CLIENT_URL', CLIENT_URL);
    }
  });
});

describe('when CLIENT_URL is not a usable URL', () => {
  it.each(['localhost:3000', 'javascript:alert(1)', 'not-a-url', 'https://', '//other.example'])(
    'refuses to start or finish a flow with CLIENT_URL=%s',
    async (value) => {
      vi.stubEnv('CLIENT_URL', value);
      try {
        const { createApp } = await import('../src/app.js');
        const app = createApp();

        const auth = await request(app).get('/api/gmail/auth').set('Authorization', 'Bearer test-token:user_a');
        expect(auth.status).toBe(503);
        expect(await ctx.OAuthState.countDocuments()).toBe(0);

        const cb = await request(app).get('/api/gmail/callback?error=access_denied');
        expect(cb.status).toBe(503);
        expect(cb.headers.location).toBeUndefined();
      } finally {
        vi.stubEnv('CLIENT_URL', CLIENT_URL);
      }
    }
  );
});

describe('when MongoDB fails', () => {
  it('answers /auth with a 500 and the callback with callback_failed', async () => {
    vi.spyOn(ctx.OAuthState, 'create').mockRejectedValueOnce(new Error('connection lost'));
    const auth = await request(ctx.app).get('/api/gmail/auth').set('Authorization', 'Bearer test-token:user_a');
    expect(auth.status).toBe(500);
    expect(auth.body).toEqual({ success: false, error: 'Failed to initiate OAuth flow' });

    vi.spyOn(ctx.OAuthState, 'findOneAndDelete').mockRejectedValueOnce(new Error('connection lost'));
    expect(await validCallback(randomState())).toBe(CALLBACK_FAILED);
  });
});
