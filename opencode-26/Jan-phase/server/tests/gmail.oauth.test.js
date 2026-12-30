import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OAuthState, OAUTH_STATE_TTL_MS } from '../src/models/OAuthState.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Simulates a shared MongoDB collection across server restarts and concurrent
 * handlers, honoring unique state keys, atomic findOneAndDelete, and expiresAt filtering.
 */
function createSharedMongoOAuthStore() {
    const docs = new Map();

    return {
        docs,
        async create({ state, userId, expiresAt }) {
            if (docs.has(state)) {
                throw Object.assign(new Error('Duplicate state key'), { code: 11000 });
            }
            const record = { state, userId, expiresAt: new Date(expiresAt) };
            docs.set(state, record);
            return record;
        },
        async findOneAndDelete(filter) {
            const stateKey = filter?.state;
            if (typeof stateKey !== 'string') {
                return null;
            }
            const record = docs.get(stateKey);
            if (!record) {
                return null;
            }

            // Atomically delete first so concurrent callbacks cannot claim the same state
            docs.delete(stateKey);

            const minExpiry = filter?.expiresAt?.$gt;
            if (minExpiry && !(record.expiresAt > new Date(minExpiry))) {
                return null;
            }

            return record;
        },
    };
}

/**
 * Re-imports server modules cleanly to simulate a fresh server process instance
 * backed by the same external MongoDB state collection.
 */
async function bootServerInstance(
    sharedStore,
    { clientUrl = 'http://localhost:3000', email = 'user@example.com' } = {}
) {
    vi.resetModules();

    for (const modelName of Object.keys(mongoose.models)) {
        mongoose.deleteModel(modelName);
    }

    const { OAuthState: FreshOAuthState } = await import('../src/models/OAuthState.js');
    const { GmailToken: FreshGmailToken } = await import('../src/models/GmailToken.js');
    const gmailConfig = await import('../src/config/gmail.config.js');
    const controller = await import('../src/controllers/gmail.controller.js');

    vi.spyOn(FreshOAuthState, 'create').mockImplementation((doc) => sharedStore.create(doc));
    vi.spyOn(FreshOAuthState, 'findOneAndDelete').mockImplementation((filter) =>
        sharedStore.findOneAndDelete(filter)
    );
    const tokenSaveSpy = vi.spyOn(FreshGmailToken, 'findOneAndUpdate').mockResolvedValue({});
    const exchangeSpy = vi.spyOn(gmailConfig, 'exchangeCodeForTokens').mockResolvedValue({
        access_token: 'access-tok-123',
        refresh_token: 'refresh-tok-456',
        expiry_date: 3600 * 1000,
    });
    vi.spyOn(gmailConfig, 'getUserEmail').mockResolvedValue(email);

    const app = express();
    app.locals.clientUrl = clientUrl;
    app.use((req, _res, next) => {
        if (req.headers['x-test-user']) {
            req.user = { id: String(req.headers['x-test-user']) };
        }
        next();
    });
    app.get('/api/gmail/auth', controller.initiateAuth);
    app.get('/api/gmail/callback', controller.handleCallback);

    return { app, tokenSaveSpy, exchangeSpy };
}

describe('Durable Gmail OAuth State Store & Callback Security', () => {
    const testKeyHex = '0123456789abcdef'.repeat(4);
    let sharedStore;

    beforeEach(() => {
        sharedStore = createSharedMongoOAuthStore();
        vi.stubEnv('TOKEN_ENCRYPTION_KEY', testKeyHex);
        vi.stubEnv('GOOGLE_CLIENT_ID', 'test-client-id');
        vi.stubEnv('GOOGLE_CLIENT_SECRET', 'test-client-secret');
        vi.stubEnv('GOOGLE_REDIRECT_URI', 'http://localhost:5000/api/gmail/callback');
        vi.stubEnv('CLIENT_URL', 'http://localhost:3000');
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
    });

    it('defines OAuthState with unique state, userId, and 10-minute TTL index on expiresAt', () => {
        expect(OAUTH_STATE_TTL_MS).toBe(10 * 60 * 1000);

        const statePath = OAuthState.schema.path('state');
        const userIdPath = OAuthState.schema.path('userId');
        const expiresAtPath = OAuthState.schema.path('expiresAt');

        expect(statePath.options.required).toBe(true);
        expect(statePath.options.unique).toBe(true);
        expect(userIdPath.options.required).toBe(true);
        expect(userIdPath.options.index).toBe(true);
        expect(expiresAtPath.options.required).toBe(true);

        const indexes = OAuthState.schema.indexes();
        const ttlIndex = indexes.find(
            ([fields, opts]) => fields.expiresAt === 1 && opts.expireAfterSeconds === 0
        );
        expect(ttlIndex).toBeDefined();
    });

    it('does not retain an in-memory stateStore Map in gmail.controller.js', () => {
        const controllerPath = path.resolve(__dirname, '../src/controllers/gmail.controller.js');
        const source = fs.readFileSync(controllerPath, 'utf8');
        expect(source).not.toMatch(/\bstateStore\b/);
    });

    it('persists OAuth state across simulated server restarts and consumes it on valid callback', async () => {
        const instanceA = await bootServerInstance(sharedStore);

        const authRes = await request(instanceA.app)
            .get('/api/gmail/auth')
            .set('x-test-user', 'user_abc');

        expect(authRes.status).toBe(200);
        expect(authRes.body.success).toBe(true);

        const state = new URL(authRes.body.authUrl).searchParams.get('state');
        expect(state).toBeTruthy();
        expect(sharedStore.docs.has(state)).toBe(true);

        // Simulate full server restart by wiping module cache and booting a brand-new Express/controller graph
        const instanceB = await bootServerInstance(sharedStore, { email: 'restarted@example.com' });
        const callbackRes = await request(instanceB.app).get('/api/gmail/callback').query({
            code: 'valid-google-code',
            state,
        });

        expect(callbackRes.status).toBe(302);
        expect(callbackRes.headers.location).toBe('http://localhost:3000/settings?gmail=success');
        expect(instanceB.tokenSaveSpy).toHaveBeenCalledTimes(1);
        expect(instanceB.tokenSaveSpy).toHaveBeenCalledWith(
            { userId: 'user_abc' },
            expect.objectContaining({
                userId: 'user_abc',
                email: 'restarted@example.com',
            }),
            { upsert: true, new: true }
        );
        expect(sharedStore.docs.has(state)).toBe(false);
    });

    it('rejects replayed state tokens after first callback succeeds', async () => {
        const { app, exchangeSpy } = await bootServerInstance(sharedStore);

        const authRes = await request(app)
            .get('/api/gmail/auth')
            .set('x-test-user', 'user_replay');
        const state = new URL(authRes.body.authUrl).searchParams.get('state');

        const first = await request(app).get('/api/gmail/callback').query({
            code: 'code-1',
            state,
        });
        expect(first.status).toBe(302);
        expect(first.headers.location).toBe('http://localhost:3000/settings?gmail=success');

        const replay = await request(app).get('/api/gmail/callback').query({
            code: 'code-1',
            state,
        });
        expect(replay.status).toBe(302);
        expect(replay.headers.location).toBe(
            'http://localhost:3000/settings?gmail=error&message=invalid_state'
        );
        expect(exchangeSpy).toHaveBeenCalledTimes(1);
    });

    it('allows only one concurrent callback to succeed for the same state token', async () => {
        const { app, exchangeSpy } = await bootServerInstance(sharedStore);

        const authRes = await request(app)
            .get('/api/gmail/auth')
            .set('x-test-user', 'user_race');
        const state = new URL(authRes.body.authUrl).searchParams.get('state');

        const [res1, res2] = await Promise.all([
            request(app).get('/api/gmail/callback').query({ code: 'race-code', state }),
            request(app).get('/api/gmail/callback').query({ code: 'race-code', state }),
        ]);

        const locations = [res1.headers.location, res2.headers.location].sort();
        expect(locations).toEqual([
            'http://localhost:3000/settings?gmail=error&message=invalid_state',
            'http://localhost:3000/settings?gmail=success',
        ]);
        expect(exchangeSpy).toHaveBeenCalledTimes(1);
    });

    it('rejects expired state tokens', async () => {
        const { app, exchangeSpy } = await bootServerInstance(sharedStore);

        await sharedStore.create({
            state: 'expired-state-token',
            userId: 'user_expired',
            expiresAt: new Date(Date.now() - 5000),
        });

        const res = await request(app).get('/api/gmail/callback').query({
            code: 'some-code',
            state: 'expired-state-token',
        });

        expect(res.status).toBe(302);
        expect(res.headers.location).toBe(
            'http://localhost:3000/settings?gmail=error&message=invalid_state'
        );
        expect(exchangeSpy).not.toHaveBeenCalled();
    });

    it('rejects missing state and NoSQL operator objects in query parameters', async () => {
        const { app } = await bootServerInstance(sharedStore);

        await sharedStore.create({
            state: 'legit-state-token',
            userId: 'user_victim',
            expiresAt: new Date(Date.now() + 60_000),
        });

        const missingState = await request(app).get('/api/gmail/callback?code=abc');
        expect(missingState.status).toBe(302);
        expect(missingState.headers.location).toBe(
            'http://localhost:3000/settings?gmail=error&message=invalid_state'
        );

        const operatorInjection = await request(app).get(
            '/api/gmail/callback?code=abc&state[$ne]=wrong'
        );
        expect(operatorInjection.status).toBe(302);
        expect(operatorInjection.headers.location).toBe(
            'http://localhost:3000/settings?gmail=error&message=invalid_state'
        );
        expect(sharedStore.docs.has('legit-state-token')).toBe(true);
    });

    it('never allows open-redirect injection via query params or malformed CLIENT_URL', async () => {
        const { app } = await bootServerInstance(sharedStore, {
            clientUrl: 'https://app.subsentry.test/dashboard,http://localhost:3000',
        });

        const authRes = await request(app)
            .get('/api/gmail/auth')
            .set('x-test-user', 'user_redirect');
        const state = new URL(authRes.body.authUrl).searchParams.get('state');

        const res = await request(app).get('/api/gmail/callback').query({
            code: 'valid-code',
            state,
            redirect: 'https://evil.example/phish',
            next: '//attacker.example',
            CLIENT_URL: 'https://evil.example',
        });

        expect(res.status).toBe(302);
        expect(res.headers.location).toBe('https://app.subsentry.test/settings?gmail=success');

        const unsafeInstance = await bootServerInstance(sharedStore, {
            clientUrl: 'javascript:alert(1)',
        });
        const unsafeRes = await request(unsafeInstance.app).get('/api/gmail/callback?code=abc');
        expect(unsafeRes.status).toBe(302);
        expect(unsafeRes.headers.location).toBe(
            'http://localhost:3000/settings?gmail=error&message=invalid_state'
        );
    });
});
