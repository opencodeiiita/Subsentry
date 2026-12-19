import crypto from 'node:crypto';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { OAuthState, OAUTH_STATE_TTL_MS } from '../src/models/OAuthState.js';
import { GmailToken } from '../src/models/GmailToken.js';
import * as gmailConfig from '../src/config/gmail.config.js';
import { createApp } from '../src/app.js';

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function createBearerJwt(userId) {
    const b64url = (obj) =>
        Buffer.from(JSON.stringify(obj))
            .toString('base64')
            .replace(/=/g, '')
            .replace(/\+/g, '-')
            .replace(/\//g, '_');

    const now = Math.floor(Date.now() / 1000);
    const header = b64url({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' });
    const payload = b64url({
        sub: userId,
        iss: 'https://clerk.example.com',
        azp: 'http://localhost:3000',
        iat: now - 10,
        nbf: now - 10,
        exp: now + 300,
    });
    const signingInput = `${header}.${payload}`;
    const sig = crypto
        .sign('RSA-SHA256', Buffer.from(signingInput), privateKey)
        .toString('base64')
        .replace(/=/g, '')
        .replace(/\+/g, '-')
        .replace(/\//g, '_');
    return `Bearer ${signingInput}.${sig}`;
}

/**
 * In-memory Mongo-compatible backing store for OAuthState so tests can verify
 * persistence across app restarts, TTL filtering, and atomic findOneAndDelete.
 */
function createInMemoryOAuthStateStore() {
    const docs = new Map();

    const createSpy = vi.spyOn(OAuthState, 'create').mockImplementation(async (doc) => {
        if (docs.has(doc.state)) {
            const err = new Error('Duplicate key');
            err.code = 11000;
            throw err;
        }
        const record = { ...doc };
        docs.set(doc.state, record);
        return record;
    });

    const findOneAndDeleteSpy = vi
        .spyOn(OAuthState, 'findOneAndDelete')
        .mockImplementation(async (filter) => {
            const record = docs.get(filter.state);
            if (!record) return null;

            const minExpiry = filter.expiresAt?.$gt;
            if (minExpiry && !(record.expiresAt > minExpiry)) {
                return null;
            }

            docs.delete(filter.state);
            return record;
        });

    return { docs, createSpy, findOneAndDeleteSpy };
}

describe('Gmail OAuth durable state store', () => {
    let store;

    beforeEach(() => {
        vi.stubEnv('CLIENT_URL', 'http://localhost:3000');
        vi.stubEnv('CLERK_JWT_KEY', publicKey);
        vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
        vi.stubEnv('CLERK_CLOCK_SKEW_MS', '5000');
        delete process.env.CLERK_SECRET_KEY;
        vi.stubEnv(
            'TOKEN_ENCRYPTION_KEY',
            '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
        );

        store = createInMemoryOAuthStateStore();

        vi.spyOn(gmailConfig, 'generateState').mockReturnValue('test-csrf-state-123');
        vi.spyOn(gmailConfig, 'generateAuthUrl').mockImplementation(
            (state) => `https://accounts.google.com/o/oauth2/v2/auth?state=${state}`
        );
        vi.spyOn(gmailConfig, 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'mock-access-token',
            refresh_token: 'mock-refresh-token',
            expiry_date: 3600 * 1000,
        });
        vi.spyOn(gmailConfig, 'getUserEmail').mockResolvedValue('user@example.com');
        vi.spyOn(GmailToken, 'findOneAndUpdate').mockResolvedValue({});
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it('defines OAuthState schema with unique state index and 0s TTL index on expiresAt', () => {
        const schema = OAuthState.schema;
        expect(schema.path('state').options.required).toBe(true);
        expect(schema.path('state').options.unique).toBe(true);
        expect(schema.path('userId').options.required).toBe(true);
        expect(schema.path('expiresAt').options.required).toBe(true);

        const indexes = schema.indexes();
        const ttlIndex = indexes.find(
            ([fields, opts]) => fields.expiresAt === 1 && opts?.expireAfterSeconds === 0
        );
        expect(ttlIndex).toBeDefined();
    });

    it('requires authentication on GET /api/gmail/auth', async () => {
        const app = createApp();
        const res = await request(app).get('/api/gmail/auth');
        expect(res.status).toBe(401);
        expect(store.createSpy).not.toHaveBeenCalled();
    });

    it('persists OAuth state in DB and survives server restart (new app instance)', async () => {
        const firstInstance = createApp();
        const before = Date.now();

        const authRes = await request(firstInstance)
            .get('/api/gmail/auth')
            .set('Authorization', createBearerJwt('user-42'));

        expect(authRes.status).toBe(200);
        expect(authRes.body.success).toBe(true);
        expect(authRes.body.authUrl).toContain('state=test-csrf-state-123');
        expect(store.createSpy).toHaveBeenCalledTimes(1);

        const saved = store.docs.get('test-csrf-state-123');
        expect(saved).toBeDefined();
        expect(saved.userId).toBe('user-42');
        expect(saved.expiresAt.getTime()).toBeGreaterThanOrEqual(
            before + OAUTH_STATE_TTL_MS - 1000
        );

        // Simulate a process restart / different instance handling the callback
        const restartedInstance = createApp();
        const callbackRes = await request(restartedInstance).get(
            '/api/gmail/callback?code=auth-code-1&state=test-csrf-state-123'
        );

        expect(callbackRes.status).toBe(302);
        expect(callbackRes.headers.location).toBe('http://localhost:3000/settings?gmail=success');
        expect(store.findOneAndDeleteSpy).toHaveBeenCalledWith({
            state: 'test-csrf-state-123',
            expiresAt: { $gt: expect.any(Date) },
        });
        expect(GmailToken.findOneAndUpdate).toHaveBeenCalledWith(
            { userId: 'user-42' },
            expect.objectContaining({
                userId: 'user-42',
                email: 'user@example.com',
            }),
            { upsert: true, new: true }
        );
    });

    it('rejects expired state tokens and redirects with invalid_state', async () => {
        store.docs.set('expired-state', {
            state: 'expired-state',
            userId: 'user-42',
            expiresAt: new Date(Date.now() - 60 * 1000),
        });

        const app = createApp();
        const res = await request(app).get(
            '/api/gmail/callback?code=auth-code-1&state=expired-state'
        );

        expect(res.status).toBe(302);
        expect(res.headers.location).toBe(
            'http://localhost:3000/settings?gmail=error&message=invalid_state'
        );
        expect(gmailConfig.exchangeCodeForTokens).not.toHaveBeenCalled();
    });

    it('rejects replay attempts on the same state token', async () => {
        const app = createApp();
        await request(app)
            .get('/api/gmail/auth')
            .set('Authorization', createBearerJwt('user-42'));

        const firstCallback = await request(app).get(
            '/api/gmail/callback?code=auth-code-1&state=test-csrf-state-123'
        );
        expect(firstCallback.status).toBe(302);
        expect(firstCallback.headers.location).toBe('http://localhost:3000/settings?gmail=success');

        const replayCallback = await request(app).get(
            '/api/gmail/callback?code=auth-code-1&state=test-csrf-state-123'
        );
        expect(replayCallback.status).toBe(302);
        expect(replayCallback.headers.location).toBe(
            'http://localhost:3000/settings?gmail=error&message=invalid_state'
        );
        expect(gmailConfig.exchangeCodeForTokens).toHaveBeenCalledTimes(1);
    });

    it('allows only one concurrent callback with the same state to succeed', async () => {
        const app = createApp();
        await request(app)
            .get('/api/gmail/auth')
            .set('Authorization', createBearerJwt('user-42'));

        const [resA, resB] = await Promise.all([
            request(app).get('/api/gmail/callback?code=auth-code-1&state=test-csrf-state-123'),
            request(app).get('/api/gmail/callback?code=auth-code-1&state=test-csrf-state-123'),
        ]);

        const locations = [resA.headers.location, resB.headers.location].sort();
        expect(locations).toEqual([
            'http://localhost:3000/settings?gmail=error&message=invalid_state',
            'http://localhost:3000/settings?gmail=success',
        ]);
        expect(gmailConfig.exchangeCodeForTokens).toHaveBeenCalledTimes(1);
    });

    it('rejects missing or non-string query parameters cleanly', async () => {
        const app = createApp();

        const missingState = await request(app).get('/api/gmail/callback?code=abc');
        expect(missingState.status).toBe(302);
        expect(missingState.headers.location).toBe(
            'http://localhost:3000/settings?gmail=error&message=missing_params'
        );

        const arrayState = await request(app).get(
            '/api/gmail/callback?code=abc&state=one&state=two'
        );
        expect(arrayState.status).toBe(302);
        expect(arrayState.headers.location).toBe(
            'http://localhost:3000/settings?gmail=error&message=missing_params'
        );
    });

    it('prevents open-redirect injection when CLIENT_URL has an unsafe scheme or path', async () => {
        vi.stubEnv('CLIENT_URL', 'javascript:alert(1)');
        const app = createApp();

        const res = await request(app).get('/api/gmail/callback?error=access_denied');
        expect(res.status).toBe(302);
        expect(res.headers.location).toBe('http://localhost:3000/settings?gmail=denied');
    });
});
