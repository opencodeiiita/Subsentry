import { describe, it, expect, beforeEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { OAuthState, OAUTH_STATE_TTL_MS } from '../src/models/OAuthState.js';
import { GmailToken } from '../src/models/GmailToken.js';
import * as gmailConfig from '../src/config/gmail.config.js';
import {
    initiateAuth,
    handleCallback,
    buildSettingsRedirectUrl,
} from '../src/controllers/gmail.controller.js';

const TEST_CLIENT_URL = 'http://localhost:3000';

/**
 * Simulated durable DB collection for OAuthState that persists across
 * simulated server restarts (module re-imports) and enforces atomic
 * single-use findOneAndDelete with TTL filtering.
 */
function createMockDbCollection() {
    const docs = new Map();

    const create = vi.fn(async ({ state, userId, expiresAt }) => {
        if (docs.has(state)) {
            const err = new Error('E11000 duplicate key error');
            err.code = 11000;
            throw err;
        }
        const record = { state, userId, expiresAt: new Date(expiresAt) };
        docs.set(state, record);
        return record;
    });

    const findOneAndDelete = vi.fn(async (query) => {
        const record = docs.get(query.state);
        if (!record) return null;
        const gt = query.expiresAt?.$gt;
        if (gt && !(record.expiresAt > gt)) {
            return null;
        }
        // Atomic consume: synchronously delete before any await yields
        docs.delete(query.state);
        return record;
    });

    return { docs, create, findOneAndDelete };
}

function createMockRes() {
    const res = {
        statusCode: 200,
        body: null,
        redirectUrl: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        },
        redirect(url) {
            this.redirectUrl = url;
            return this;
        },
    };
    return res;
}

describe('Durable Gmail OAuth State Store (#485)', () => {
    let db;

    beforeEach(() => {
        vi.restoreAllMocks();
        db = createMockDbCollection();

        vi.spyOn(OAuthState, 'create').mockImplementation(db.create);
        vi.spyOn(OAuthState, 'findOneAndDelete').mockImplementation(db.findOneAndDelete);
        vi.spyOn(GmailToken, 'findOneAndUpdate').mockResolvedValue({});
        vi.spyOn(gmailConfig, 'generateAuthUrl').mockImplementation(
            (state) => `http://localhost:9999/oauth?state=${state}`
        );
        vi.spyOn(gmailConfig, 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access-tok',
            refresh_token: 'refresh-tok',
            expiry_date: 3600 * 1000,
        });
        vi.spyOn(gmailConfig, 'getUserEmail').mockResolvedValue('user@localhost.test');
        vi.spyOn(gmailConfig, 'encryptToken').mockImplementation((t) => `enc:${t}`);
    });

    it('defines a unique index on state and a 10-minute TTL index on expiresAt', () => {
        expect(OAUTH_STATE_TTL_MS).toBe(10 * 60 * 1000);

        const statePath = OAuthState.schema.path('state');
        expect(statePath.options.required).toBe(true);
        expect(statePath.options.unique).toBe(true);

        const indexes = OAuthState.schema.indexes();
        const ttlIndex = indexes.find(
            ([fields, opts]) => fields.expiresAt === 1 && opts?.expireAfterSeconds === 0
        );
        expect(ttlIndex).toBeDefined();
    });

    it('completes a valid OAuth flow and consumes state atomically', async () => {
        vi.spyOn(gmailConfig, 'generateState').mockReturnValue('state-valid-123');

        const authReq = {
            user: { id: 'user_abc' },
            app: { locals: { clientUrl: TEST_CLIENT_URL } },
        };
        const authRes = createMockRes();
        await initiateAuth(authReq, authRes);

        expect(authRes.body).toEqual({
            success: true,
            authUrl: 'http://localhost:9999/oauth?state=state-valid-123',
        });
        expect(db.docs.has('state-valid-123')).toBe(true);

        const cbReq = {
            query: { code: 'google-auth-code', state: 'state-valid-123' },
            app: { locals: { clientUrl: TEST_CLIENT_URL } },
        };
        const cbRes = createMockRes();
        await handleCallback(cbReq, cbRes);

        expect(cbRes.redirectUrl).toBe(`${TEST_CLIENT_URL}/settings?gmail=success`);
        expect(db.docs.has('state-valid-123')).toBe(false);
        expect(GmailToken.findOneAndUpdate).toHaveBeenCalledWith(
            { userId: 'user_abc' },
            expect.objectContaining({ userId: 'user_abc', email: 'user@localhost.test' }),
            { upsert: true, new: true }
        );
    });

    it('survives a simulated server restart because state is persisted in DB', async () => {
        vi.spyOn(gmailConfig, 'generateState').mockReturnValue('state-restart-456');

        const authReq = {
            user: { id: 'user_restart' },
            app: { locals: { clientUrl: TEST_CLIENT_URL } },
        };
        await initiateAuth(authReq, createMockRes());
        expect(db.docs.has('state-restart-456')).toBe(true);

        // Simulate a fresh server process by resetting the module registry and re-importing
        vi.resetModules();
        for (const name of Object.keys(mongoose.models)) {
            mongoose.deleteModel(name);
        }
        const { OAuthState: FreshOAuthState } = await import('../src/models/OAuthState.js');
        const { GmailToken: FreshGmailToken } = await import('../src/models/GmailToken.js');
        const freshGmailConfig = await import('../src/config/gmail.config.js');
        const freshController = await import('../src/controllers/gmail.controller.js');

        vi.spyOn(FreshOAuthState, 'findOneAndDelete').mockImplementation(db.findOneAndDelete);
        vi.spyOn(FreshGmailToken, 'findOneAndUpdate').mockResolvedValue({});
        vi.spyOn(freshGmailConfig, 'exchangeCodeForTokens').mockResolvedValue({
            access_token: 'access-tok-2',
            refresh_token: 'refresh-tok-2',
            expiry_date: 3600 * 1000,
        });
        vi.spyOn(freshGmailConfig, 'getUserEmail').mockResolvedValue('user@localhost.test');
        vi.spyOn(freshGmailConfig, 'encryptToken').mockImplementation((t) => `enc:${t}`);

        const cbReq = {
            query: { code: 'fresh-code', state: 'state-restart-456' },
            app: { locals: { clientUrl: TEST_CLIENT_URL } },
        };
        const cbRes = createMockRes();
        await freshController.handleCallback(cbReq, cbRes);

        expect(cbRes.redirectUrl).toBe(`${TEST_CLIENT_URL}/settings?gmail=success`);
        expect(db.docs.has('state-restart-456')).toBe(false);
    });

    it('rejects expired state tokens with invalid_state', async () => {
        await db.create({
            state: 'state-expired-789',
            userId: 'user_exp',
            expiresAt: new Date(Date.now() - 1000),
        });

        const cbReq = {
            query: { code: 'auth-code', state: 'state-expired-789' },
            app: { locals: { clientUrl: TEST_CLIENT_URL } },
        };
        const cbRes = createMockRes();
        await handleCallback(cbReq, cbRes);

        expect(cbRes.redirectUrl).toBe(
            `${TEST_CLIENT_URL}/settings?gmail=error&message=invalid_state`
        );
        expect(gmailConfig.exchangeCodeForTokens).not.toHaveBeenCalled();
    });

    it('rejects missing or non-string state tokens with invalid_state', async () => {
        for (const badState of [undefined, '', '   ', { $ne: null }, ['a', 'b']]) {
            const cbReq = {
                query: { code: 'auth-code', state: badState },
                app: { locals: { clientUrl: TEST_CLIENT_URL } },
            };
            const cbRes = createMockRes();
            await handleCallback(cbReq, cbRes);

            expect(cbRes.redirectUrl).toBe(
                `${TEST_CLIENT_URL}/settings?gmail=error&message=invalid_state`
            );
        }
        expect(db.findOneAndDelete).not.toHaveBeenCalled();
    });

    it('blocks replay attempts when the same state is reused', async () => {
        await db.create({
            state: 'state-once-999',
            userId: 'user_replay',
            expiresAt: new Date(Date.now() + OAUTH_STATE_TTL_MS),
        });

        const req1 = {
            query: { code: 'code-1', state: 'state-once-999' },
            app: { locals: { clientUrl: TEST_CLIENT_URL } },
        };
        const res1 = createMockRes();
        await handleCallback(req1, res1);
        expect(res1.redirectUrl).toBe(`${TEST_CLIENT_URL}/settings?gmail=success`);

        const req2 = {
            query: { code: 'code-2', state: 'state-once-999' },
            app: { locals: { clientUrl: TEST_CLIENT_URL } },
        };
        const res2 = createMockRes();
        await handleCallback(req2, res2);
        expect(res2.redirectUrl).toBe(
            `${TEST_CLIENT_URL}/settings?gmail=error&message=invalid_state`
        );
    });

    it('allows only one concurrent callback to succeed for the same state', async () => {
        await db.create({
            state: 'state-race-111',
            userId: 'user_race',
            expiresAt: new Date(Date.now() + OAUTH_STATE_TTL_MS),
        });

        const resA = createMockRes();
        const resB = createMockRes();

        await Promise.all([
            handleCallback(
                {
                    query: { code: 'code-a', state: 'state-race-111' },
                    app: { locals: { clientUrl: TEST_CLIENT_URL } },
                },
                resA
            ),
            handleCallback(
                {
                    query: { code: 'code-b', state: 'state-race-111' },
                    app: { locals: { clientUrl: TEST_CLIENT_URL } },
                },
                resB
            ),
        ]);

        const redirects = [resA.redirectUrl, resB.redirectUrl].sort();
        expect(redirects).toEqual([
            `${TEST_CLIENT_URL}/settings?gmail=error&message=invalid_state`,
            `${TEST_CLIENT_URL}/settings?gmail=success`,
        ]);
    });

    it('prevents open-redirect injection in CLIENT_URL redirect construction', () => {
        expect(buildSettingsRedirectUrl('javascript:alert(1)', { gmail: 'success' })).toBeNull();
        expect(buildSettingsRedirectUrl('//127.0.0.1:4444', { gmail: 'success' })).toBeNull();
        expect(
            buildSettingsRedirectUrl(`${TEST_CLIENT_URL}/some/path?next=//127.0.0.1:4444`, {
                gmail: 'error',
                message: 'invalid_state',
            })
        ).toBe(`${TEST_CLIENT_URL}/settings?gmail=error&message=invalid_state`);
    });
});
