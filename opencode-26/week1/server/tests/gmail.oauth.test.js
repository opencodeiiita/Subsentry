import { vi, describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';

process.env.CLIENT_URL = 'http://localhost:3000';
process.env.NODE_ENV = 'test';

// Mock Clerk verification: "alice-token" authenticates as user_alice.
vi.mock('@clerk/backend', () => ({
  verifyToken: vi.fn(async (token) => {
    if (token === 'alice-token') return { sub: 'user_alice', email: 'alice@test.dev' };
    if (token === 'bob-token') return { sub: 'user_bob', email: 'bob@test.dev' };
    throw new Error('invalid token');
  }),
}));

// Mock the Gmail/Google boundary so no real OAuth or network calls happen.
let stateCounter = 0;
vi.mock('../src/config/gmail.config.js', () => ({
  generateState: vi.fn(() => `TEST_STATE_${++stateCounter}`),
  generateAuthUrl: vi.fn((state) => `https://accounts.google.com/o/oauth2/auth?state=${state}`),
  exchangeCodeForTokens: vi.fn(async () => ({
    access_token: 'ya29.test-access',
    refresh_token: '1//test-refresh',
    expiry_date: Date.now() + 3600e3,
  })),
  getUserEmail: vi.fn(async () => 'alice@gmail.com'),
  refreshAccessToken: vi.fn(async () => ({ access_token: 'ya29.new' })),
  encryptToken: vi.fn((t) => `enc:${t}`),
  decryptToken: vi.fn((t) => (t.startsWith('enc:') ? t.slice(4) : t)),
  decryptTokenWithMeta: vi.fn((t) => ({ plaintext: t.startsWith('enc:') ? t.slice(4) : t, needsReencrypt: false })),
  reencryptIfNeeded: vi.fn((t) => t),
  searchEmails: vi.fn(async () => ({ messages: [] })),
  getEmailMetadata: vi.fn(async () => ({})),
  createOAuth2Client: vi.fn(() => ({})),
  validateEncryptionConfig: vi.fn(() => {}),
  getEncryptionKey: vi.fn(() => 'a'.repeat(64)),
  getPreviousEncryptionKey: vi.fn(() => null),
}));

import { OAuthState, OAUTH_STATE_TTL_MS } from '../src/models/OAuthState.js';
import { GmailToken } from '../src/models/GmailToken.js';
import { startTestDb, clearTestDb, stopTestDb } from './helpers/testDb.js';

const auth = (token) => ({ Authorization: `Bearer ${token}` });

let app;

async function initiateAndGetState(token = 'alice-token') {
  const res = await request(app).get('/api/gmail/auth').set(auth(token));
  expect(res.status).toBe(200);
  const state = new URL(res.body.authUrl).searchParams.get('state');
  expect(state).toBeTruthy();
  return { state, res };
}

describe('Gmail OAuth durable state store', () => {
  beforeAll(async () => {
    await startTestDb();
    // Import app AFTER env vars are set (app.locals.clientUrl is captured at import).
    const mod = await import('../src/app.js');
    app = mod.default;
  });

  afterAll(async () => {
    await stopTestDb();
  });

  beforeEach(async () => {
    await clearTestDb();
    stateCounter = 0;
  });

  it('persists state in MongoDB with userId and ~10min expiry on /auth', async () => {
    const { state } = await initiateAndGetState();

    const doc = await OAuthState.findOne({ state });
    expect(doc).not.toBeNull();
    expect(doc.userId).toBe('user_alice');
    const ttlMs = doc.expiresAt.getTime() - Date.now();
    expect(ttlMs).toBeGreaterThan(OAUTH_STATE_TTL_MS - 60_000);
    expect(ttlMs).toBeLessThanOrEqual(OAUTH_STATE_TTL_MS + 5_000);
  });

  it('completes the callback: state consumed, GmailToken saved, success redirect', async () => {
    const { state } = await initiateAndGetState();

    const res = await request(app)
      .get('/api/gmail/callback')
      .query({ code: 'auth-code-123', state });

    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('/settings?gmail=success');

    // State is strictly single-use — document removed.
    expect(await OAuthState.findOne({ state })).toBeNull();

    const token = await GmailToken.findOne({ userId: 'user_alice' });
    expect(token).not.toBeNull();
    expect(token.email).toBe('alice@gmail.com');
  });

  it('rejects a replayed state token (single-use)', async () => {
    const { state } = await initiateAndGetState();
    await request(app).get('/api/gmail/callback').query({ code: 'c', state });

    const replay = await request(app)
      .get('/api/gmail/callback')
      .query({ code: 'c', state });
    expect(replay.status).toBe(302);
    expect(replay.headers.location).toContain('message=invalid_state');
  });

  it('rejects an unknown state token', async () => {
    const res = await request(app)
      .get('/api/gmail/callback')
      .query({ code: 'c', state: 'never-issued' });
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('message=invalid_state');
  });

  it('rejects an expired state token', async () => {
    await OAuthState.create({
      state: 'EXPIRED_STATE',
      userId: 'user_alice',
      expiresAt: new Date(Date.now() - 1000),
    });

    const res = await request(app)
      .get('/api/gmail/callback')
      .query({ code: 'c', state: 'EXPIRED_STATE' });
    expect(res.headers.location).toContain('message=invalid_state');
  });

  it('state survives a simulated restart (stored in DB, not memory)', async () => {
    const { state } = await initiateAndGetState('alice-token');

    // Simulate restart: nothing in-process holds the state — the doc is in Mongo.
    const persisted = await OAuthState.findOne({ state }).lean();
    expect(persisted).toBeTruthy();

    // A "fresh" request can still consume it.
    const res = await request(app)
      .get('/api/gmail/callback')
      .query({ code: 'c', state });
    expect(res.headers.location).toContain('gmail=success');
  });

  it('does not leak state between users', async () => {
    const alice = await initiateAndGetState('alice-token');
    await initiateAndGetState('bob-token');

    const docs = await OAuthState.find({}).lean();
    expect(docs).toHaveLength(2);
    const aliceDoc = docs.find((d) => d.state === alice.state);
    expect(aliceDoc.userId).toBe('user_alice');
  });

  it('redirects to gmail=denied when the user declines consent', async () => {
    const res = await request(app)
      .get('/api/gmail/callback')
      .query({ error: 'access_denied' });
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('gmail=denied');
  });

  it('redirects to missing_params when code/state are absent', async () => {
    const res = await request(app).get('/api/gmail/callback');
    expect(res.headers.location).toContain('message=missing_params');
  });

  it('requires authentication on /auth', async () => {
    const res = await request(app).get('/api/gmail/auth');
    expect(res.status).toBe(401);
  });
});
