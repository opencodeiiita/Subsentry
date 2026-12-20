import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.resolve(__dirname, '..');

// Simulated persistent MongoDB collections that survive server restarts
const persistentStateCollection = new Map();
const persistentTokenCollection = new Map();

const exchangeCodeMock = vi.fn();
const getUserEmailMock = vi.fn();

vi.mock('../src/config/gmail.config.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    exchangeCodeForTokens: exchangeCodeMock,
    getUserEmail: getUserEmailMock,
  };
});

function base64Url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(JSON.stringify(input));
  return buf
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function createRs256Jwt(payload, privateKey) {
  const header = { alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' };
  const signingInput = `${base64Url(header)}.${base64Url(payload)}`;
  const signature = crypto
    .sign('RSA-SHA256', Buffer.from(signingInput), privateKey)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  return `${signingInput}.${signature}`;
}

function bindDurableStoreMocks(OAuthState, GmailToken) {
  vi.spyOn(OAuthState, 'create').mockImplementation(async (doc) => {
    if (persistentStateCollection.has(doc.state)) {
      const err = new Error('E11000 duplicate key error');
      err.code = 11000;
      throw err;
    }
    const stored = {
      _id: crypto.randomUUID(),
      state: doc.state,
      userId: doc.userId,
      expiresAt: new Date(doc.expiresAt),
    };
    persistentStateCollection.set(doc.state, stored);
    return stored;
  });

  vi.spyOn(OAuthState, 'findOneAndDelete').mockImplementation(async (filter) => {
    if (!filter || typeof filter.state !== 'string') {
      return null;
    }
    const record = persistentStateCollection.get(filter.state);
    if (!record) {
      return null;
    }
    const minExpiry = filter.expiresAt?.$gt;
    if (minExpiry instanceof Date && record.expiresAt.getTime() <= minExpiry.getTime()) {
      return null;
    }
    persistentStateCollection.delete(filter.state);
    return { ...record };
  });

  vi.spyOn(GmailToken, 'findOneAndUpdate').mockImplementation(async (filter, update) => {
    const stored = { ...update, userId: filter.userId };
    persistentTokenCollection.set(filter.userId, stored);
    return stored;
  });
}

async function resetModulesForRestart() {
  for (const name of Object.keys(mongoose.models)) {
    delete mongoose.models[name];
  }
  vi.resetModules();
  const freshMongoose = (await import('mongoose')).default;
  for (const name of Object.keys(freshMongoose.models)) {
    delete freshMongoose.models[name];
  }
}

async function bootAppInstance() {
  const [{ createApp }, { OAuthState, OAUTH_STATE_TTL_MS }, { GmailToken }] = await Promise.all([
    import('../src/app.js'),
    import('../src/models/OAuthState.js'),
    import('../src/models/GmailToken.js'),
  ]);
  bindDurableStoreMocks(OAuthState, GmailToken);
  return { app: createApp(), OAuthState, OAUTH_STATE_TTL_MS, GmailToken };
}

describe('Durable Gmail OAuth State Store (#485)', () => {
  const savedEnv = {};
  let clerkPrivateKey;
  let clerkPublicKey;
  let userToken;

  beforeAll(() => {
    for (const key of [
      'TOKEN_ENCRYPTION_KEY',
      'GOOGLE_CLIENT_ID',
      'GOOGLE_CLIENT_SECRET',
      'GOOGLE_REDIRECT_URI',
      'CLIENT_URL',
      'CLERK_JWT_KEY',
      'CLERK_SECRET_KEY',
    ]) {
      savedEnv[key] = process.env[key];
    }

    const pair = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    clerkPrivateKey = pair.privateKey;
    clerkPublicKey = pair.publicKey;

    const now = Math.floor(Date.now() / 1000);
    userToken = createRs256Jwt(
      {
        sub: 'user_oauth_1',
        iss: 'https://clerk.example.com',
        iat: now - 10,
        nbf: now - 10,
        exp: now + 600,
      },
      clerkPrivateKey
    );
  });

  beforeEach(() => {
    persistentStateCollection.clear();
    persistentTokenCollection.clear();
    exchangeCodeMock.mockReset();
    getUserEmailMock.mockReset();

    process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
    process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';
    process.env.GOOGLE_CLIENT_SECRET = 'test-google-client-secret';
    process.env.GOOGLE_REDIRECT_URI = 'http://localhost:5000/api/gmail/callback';
    process.env.CLIENT_URL = 'http://localhost:3000';
    process.env.CLERK_JWT_KEY = clerkPublicKey;
    delete process.env.CLERK_SECRET_KEY;

    exchangeCodeMock.mockResolvedValue({
      access_token: 'ya29.test_access_token',
      refresh_token: '1//test_refresh_token',
      expiry_date: 3600 * 1000,
    });
    getUserEmailMock.mockResolvedValue('user@example.com');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it('defines OAuthState schema with unique state index, userId, and 10-minute TTL index', async () => {
    const { OAuthState, OAUTH_STATE_TTL_MS } = await import('../src/models/OAuthState.js');

    expect(OAUTH_STATE_TTL_MS).toBe(10 * 60 * 1000);
    expect(OAuthState.schema.path('state').options.unique).toBe(true);
    expect(OAuthState.schema.path('state').options.required).toBe(true);
    expect(OAuthState.schema.path('userId').options.required).toBe(true);
    expect(OAuthState.schema.path('expiresAt').options.required).toBe(true);

    const indexes = OAuthState.schema.indexes();
    const ttlIndex = indexes.find(
      ([fields, options]) => fields.expiresAt === 1 && options?.expireAfterSeconds === 0
    );
    expect(ttlIndex).toBeDefined();
  });

  it('does not retain any in-memory stateStore Map in gmail.controller.js', () => {
    const controllerSource = fs.readFileSync(
      path.join(SERVER_ROOT, 'src/controllers/gmail.controller.js'),
      'utf8'
    );
    expect(controllerSource).not.toContain('stateStore');
    expect(controllerSource).not.toMatch(/new\s+Map\s*\(/);
  });

  it('persists OAuth state across simulated server restarts and completes callback once', async () => {
    const instance1 = await bootAppInstance();

    const authRes = await request(instance1.app)
      .get('/api/gmail/auth')
      .set('Authorization', `Bearer ${userToken}`);

    expect(authRes.status).toBe(200);
    expect(authRes.body.success).toBe(true);

    const parsedAuthUrl = new URL(authRes.body.authUrl);
    const state = parsedAuthUrl.searchParams.get('state');
    expect(state).toMatch(/^[0-9a-f]{64}$/);
    expect(persistentStateCollection.size).toBe(1);

    const savedState = persistentStateCollection.get(state);
    expect(savedState.userId).toBe('user_oauth_1');
    expect(savedState.expiresAt.getTime()).toBeGreaterThan(Date.now() + 9 * 60 * 1000);

    // Simulate process restart / multi-instance handoff by resetting all loaded modules
    await resetModulesForRestart();
    const instance2 = await bootAppInstance();

    const callbackRes = await request(instance2.app)
      .get('/api/gmail/callback')
      .query({ code: 'auth-code-123', state });

    expect(callbackRes.status).toBe(302);
    expect(callbackRes.headers.location).toBe('http://localhost:3000/settings?gmail=success');
    expect(exchangeCodeMock).toHaveBeenCalledTimes(1);
    expect(exchangeCodeMock).toHaveBeenCalledWith('auth-code-123');
    expect(persistentStateCollection.size).toBe(0);
    expect(persistentTokenCollection.get('user_oauth_1')?.email).toBe('user@example.com');
  });

  it('rejects replayed state tokens on a second callback attempt', async () => {
    const { app } = await bootAppInstance();

    const authRes = await request(app)
      .get('/api/gmail/auth')
      .set('Authorization', `Bearer ${userToken}`);
    const state = new URL(authRes.body.authUrl).searchParams.get('state');

    const firstRes = await request(app)
      .get('/api/gmail/callback')
      .query({ code: 'auth-code-1', state });
    expect(firstRes.status).toBe(302);
    expect(firstRes.headers.location).toBe('http://localhost:3000/settings?gmail=success');

    const replayRes = await request(app)
      .get('/api/gmail/callback')
      .query({ code: 'auth-code-1', state });
    expect(replayRes.status).toBe(302);
    expect(replayRes.headers.location).toBe(
      'http://localhost:3000/settings?gmail=error&message=invalid_state'
    );
    expect(exchangeCodeMock).toHaveBeenCalledTimes(1);
  });

  it('allows only one request to succeed when concurrent callbacks share the same state', async () => {
    const { app } = await bootAppInstance();

    const authRes = await request(app)
      .get('/api/gmail/auth')
      .set('Authorization', `Bearer ${userToken}`);
    const state = new URL(authRes.body.authUrl).searchParams.get('state');

    const [resA, resB] = await Promise.all([
      request(app).get('/api/gmail/callback').query({ code: 'auth-code-concurrent', state }),
      request(app).get('/api/gmail/callback').query({ code: 'auth-code-concurrent', state }),
    ]);

    const locations = [resA.headers.location, resB.headers.location].sort();
    expect(locations).toEqual([
      'http://localhost:3000/settings?gmail=error&message=invalid_state',
      'http://localhost:3000/settings?gmail=success',
    ]);
    expect(exchangeCodeMock).toHaveBeenCalledTimes(1);
  });

  it('rejects expired state tokens even before TTL cleanup removes the document', async () => {
    const { app, OAuthState } = await bootAppInstance();
    const expiredState = crypto.randomBytes(32).toString('hex');

    await OAuthState.create({
      state: expiredState,
      userId: 'user_oauth_1',
      expiresAt: new Date(Date.now() - 1000),
    });

    const res = await request(app)
      .get('/api/gmail/callback')
      .query({ code: 'auth-code-expired', state: expiredState });

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(
      'http://localhost:3000/settings?gmail=error&message=invalid_state'
    );
    expect(exchangeCodeMock).not.toHaveBeenCalled();
  });

  it('rejects missing, empty, or non-string state parameters cleanly', async () => {
    const { app } = await bootAppInstance();

    const missingStateRes = await request(app)
      .get('/api/gmail/callback')
      .query({ code: 'auth-code-no-state' });
    expect(missingStateRes.status).toBe(302);
    expect(missingStateRes.headers.location).toBe(
      'http://localhost:3000/settings?gmail=error&message=invalid_state'
    );

    const emptyStateRes = await request(app)
      .get('/api/gmail/callback')
      .query({ code: 'auth-code-empty-state', state: '   ' });
    expect(emptyStateRes.status).toBe(302);
    expect(emptyStateRes.headers.location).toBe(
      'http://localhost:3000/settings?gmail=error&message=invalid_state'
    );

    const operatorInjectionRes = await request(app).get(
      '/api/gmail/callback?code=auth-code-inject&state[$ne]=anything'
    );
    expect(operatorInjectionRes.status).toBe(302);
    expect(operatorInjectionRes.headers.location).toBe(
      'http://localhost:3000/settings?gmail=error&message=invalid_state'
    );
    expect(exchangeCodeMock).not.toHaveBeenCalled();
  });

  it('prevents open-redirect injection via query parameters or malformed CLIENT_URL', async () => {
    vi.stubEnv('CLIENT_URL', 'https://app.subsentry.test/dashboard?redirect=https://evil.example');
    const { app } = await bootAppInstance();

    const authRes = await request(app)
      .get('/api/gmail/auth')
      .set('Authorization', `Bearer ${userToken}`);
    const state = new URL(authRes.body.authUrl).searchParams.get('state');

    const res = await request(app).get('/api/gmail/callback').query({
      code: 'auth-code-safe-redirect',
      state,
      redirect: 'https://evil.example',
      next: '//evil.example',
      clientUrl: 'https://attacker.example',
    });

    expect(res.status).toBe(302);
    assert.equal(res.headers.location, 'https://app.subsentry.test/settings?gmail=success');

    // Scheme-relative or javascript: CLIENT_URL values are rejected safely
    vi.stubEnv('CLIENT_URL', '//evil.example, javascript:alert(1)');
    app.locals.clientUrl = '//evil.example';
    const fallbackRes = await request(app)
      .get('/api/gmail/callback')
      .query({ code: 'auth-code', state: 'nonexistent-state' });

    expect(fallbackRes.status).toBe(302);
    expect(fallbackRes.headers.location).toBe(
      'http://localhost:3000/settings?gmail=error&message=invalid_state'
    );

    // Credentialed CLIENT_URL values are rejected safely
    vi.stubEnv('CLIENT_URL', 'https://attacker:secret@evil.example');
    app.locals.clientUrl = 'https://attacker:secret@evil.example';
    const credentialedRes = await request(app)
      .get('/api/gmail/callback')
      .query({ code: 'auth-code', state: 'nonexistent-state' });

    expect(credentialedRes.status).toBe(302);
    expect(credentialedRes.headers.location).toBe(
      'http://localhost:3000/settings?gmail=error&message=invalid_state'
    );
  });

  it('requires authentication on initiateAuth and guards missing clientUrl or callback params', async () => {
    const { app } = await bootAppInstance();

    const unauthRes = await request(app).get('/api/gmail/auth');
    expect(unauthRes.status).toBe(401);
    expect(persistentStateCollection.size).toBe(0);

    const deniedRes = await request(app)
      .get('/api/gmail/callback')
      .query({ error: 'access_denied', redirect: 'https://evil.example' });
    expect(deniedRes.status).toBe(302);
    expect(deniedRes.headers.location).toBe('http://localhost:3000/settings?gmail=denied');

    const missingCodeRes = await request(app)
      .get('/api/gmail/callback')
      .query({ state: 'some-nonempty-state' });
    expect(missingCodeRes.status).toBe(302);
    expect(missingCodeRes.headers.location).toBe(
      'http://localhost:3000/settings?gmail=error&message=missing_params'
    );

    app.locals.clientUrl = '';
    const unavailableRes = await request(app)
      .get('/api/gmail/callback')
      .query({ code: 'abc', state: 'def' });
    expect(unavailableRes.status).toBe(503);
  });
});
