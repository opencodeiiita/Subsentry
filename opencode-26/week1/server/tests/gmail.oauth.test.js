import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OAuthState } from '../src/models/OAuthState.js';
import { GmailToken } from '../src/models/GmailToken.js';
import { exchangeCodeForTokens } from '../src/config/gmail.config.js';

vi.mock('../src/config/gmail.config.js', async (original) => ({
  ...(await original()),
  exchangeCodeForTokens: vi.fn(),
  getUserEmail: async () => 'alice@example.test',
  encryptToken: vi.fn(() => 'encrypted'),
}));
vi.mock('../src/models/GmailToken.js', () => ({
  GmailToken: { findOneAndUpdate: vi.fn() },
}));
vi.mock('../src/services/subscriptionSaver.js', () => ({
  saveCandidates: vi.fn(),
  saveEmailSubscriptions: vi.fn(),
}));

const client = 'https://app.example.test';
const settings = `${client}/settings?gmail=`;
const invalid = `${settings}error&message=invalid_state`;
const callback = '/api/gmail/callback';

// Keep the database boundary across controller reloads without requiring a running MongoDB in CI.
let saved;
let api;
async function startApp() {
  const { default: routes } = await import('../src/routes/gmail.routes.js');
  const app = express();
  app.locals.clientUrl = client;
  app.use('/api/gmail', (req, _res, next) => {
    if (req.path === '/auth') req.user = { id: 'alice' };
    next();
  }, routes);
  return request(app);
}

async function authorize() {
  const { body } = await api.get('/api/gmail/auth').expect(200);
  return new URL(body.authUrl).searchParams.get('state');
}

beforeEach(async () => {
  saved = null;
  vi.clearAllMocks();
  exchangeCodeForTokens.mockResolvedValue({ access_token: 'access', refresh_token: 'refresh' });
  vi.spyOn(OAuthState, 'create').mockImplementation(async data => {
    saved = new OAuthState(data);
    await saved.validate();
    return saved;
  });
  vi.spyOn(OAuthState, 'findOneAndDelete').mockImplementation(async ({ state, expiresAt }) => {
    if (!saved || state !== saved.state || !(saved.expiresAt > expiresAt.$gt)) return null;
    const claimed = saved;
    saved = null;
    return claimed;
  });
  api = await startApp();
});

describe('Gmail OAuth state', () => {
  it('stores the issued state with a unique index and a ten-minute expiration', async () => {
    const indexes = OAuthState.schema.indexes();
    expect(indexes).toContainEqual([{ state: 1 }, expect.objectContaining({ unique: true })]);
    expect(indexes).toContainEqual([{ expiresAt: 1 }, expect.objectContaining({ expireAfterSeconds: 0 })]);
    const start = Date.now();
    const state = await authorize();
    expect(state).toBeTruthy();
    expect(saved).toMatchObject({ state, userId: 'alice' });
    expect(saved.expiresAt.getTime()).toBeGreaterThanOrEqual(start + 600_000);
    expect(saved.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 600_000);
  });

  it('accepts a valid callback after restart and binds it to the original user and client', async () => {
    const state = await authorize();
    vi.resetModules();
    vi.doMock('../src/models/OAuthState.js', () => ({ OAuthState }));
    const restarted = await startApp();
    await restarted.get(callback).query({
      code: 'ok', state, userId: 'bob', redirect_uri: 'https://other.example', next: '//other.example',
    }).expect(302).expect('Location', `${settings}success`);
    expect(GmailToken.findOneAndUpdate).toHaveBeenCalledWith(
      { userId: 'alice' }, expect.objectContaining({ userId: 'alice' }), expect.anything()
    );
  });

  it('rejects expired state even before the TTL monitor deletes it', async () => {
    const state = await authorize();
    saved.expiresAt = new Date(Date.now() - 1);
    await api.get(callback).query({ state, code: 'ok' }).expect(302).expect('Location', invalid);
    expect(exchangeCodeForTokens).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', {}],
    ['blank', { state: ' ' }],
    ['unknown', { state: 'unknown' }],
    ['duplicate', { state: ['a', 'b'] }],
  ])('rejects %s state without calling Google', async (_case, query) => {
    await api.get(callback).query({ code: 'ok', ...query, redirect: '//other.example' })
      .expect(302).expect('Location', invalid);
    expect(exchangeCodeForTokens).not.toHaveBeenCalled();
  });

  it('rejects a replay after successful exchange', async () => {
    const query = { code: 'ok', state: await authorize() };
    await api.get(callback).query(query).expect(302).expect('Location', `${settings}success`);
    await api.get(callback).query(query).expect(302).expect('Location', invalid);
    expect(exchangeCodeForTokens).toHaveBeenCalledTimes(1);
  });

  it('allows exactly one of two concurrent callbacks to exchange the code', async () => {
    const query = { code: 'ok', state: await authorize() };
    const send = () => api.get(callback).query(query).expect(302);
    const replies = await Promise.all([send(), send()]);
    expect(replies.map(r => r.headers.location).sort()).toEqual([invalid, `${settings}success`]);
    expect(exchangeCodeForTokens).toHaveBeenCalledTimes(1);
    expect(GmailToken.findOneAndUpdate).toHaveBeenCalledTimes(1);
  });

  it('consumes state even if the exchange fails', async () => {
    const query = { code: 'bad', state: await authorize() };
    exchangeCodeForTokens.mockRejectedValueOnce(new Error('Exchange failed'));
    await api.get(callback).query(query).expect(302).expect('Location', `${settings}error&message=callback_failed`);
    await api.get(callback).query(query).expect(302).expect('Location', invalid);
    expect(exchangeCodeForTokens).toHaveBeenCalledTimes(1);
  });

  it('checks and consumes state on denial', async () => {
    const query = { error: 'access_denied', state: await authorize() };
    await api.get(callback).query(query).expect(302).expect('Location', `${settings}denied`);
    await api.get(callback).query(query).expect(302).expect('Location', invalid);
    expect(exchangeCodeForTokens).not.toHaveBeenCalled();
  });
});
