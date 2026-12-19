import {
    describe,
    it,
    expect,
    vi,
    beforeAll,
    afterAll,
    beforeEach,
    afterEach
} from 'vitest';

import mongoose from 'mongoose';
import { execFileSync } from 'node:child_process';
import { OAuthState } from '../src/models/OAuthState.js';
import { GmailToken } from '../src/models/GmailToken.js';

import {
    handleCallback,
    initiateAuth
} from '../src/controllers/gmail.controller.js';

import * as gmailConfig from '../src/config/gmail.config.js';

vi.mock('../src/config/gmail.config.js', async (importOriginal) => {
    const original = await importOriginal();

    return {
        ...original,
        generateAuthUrl: vi.fn(),
        exchangeCodeForTokens: vi.fn(),
        getUserEmail: vi.fn()
    };
});

const clientUrl = 'http://localhost:3000';
const invalidState = `${clientUrl}/settings?gmail=error&message=invalid_state`;
const success = `${clientUrl}/settings?gmail=success`;
const denied = `${clientUrl}/settings?gmail=denied`;

function createRequest(query) {
    return {
        query,
        app: {
            locals: { clientUrl }
        }
    };
}

function createResponse() {
    return {
        redirect: vi.fn(),
        json: vi.fn(),
        status: vi.fn().mockReturnThis()
    };
}

describe('Gmail OAuth state', () => {

    // Test 1
    it('rejects a missing user ID', () => {
        const record = new OAuthState({
            state: 'test-state'
        });

        const error = record.validateSync();

        expect(error.errors.userId).toBeDefined();
    });

    // Test 2
    it('sets a default expiration time', () => {
        const record = new OAuthState({
            state: 'test-state',
            userId: 'test-user'
        });

        expect(record.expiresAt).toBeInstanceOf(Date);
    });

    // Test 3
    it('expires after 10 minutes', () => {
        const before = Date.now();

        const record = new OAuthState({
            state: 'test-expiry',
            userId: 'test-user'
        });

        const duration = record.expiresAt.getTime() - before;

        expect(duration).toBeGreaterThanOrEqual(600000);
        expect(duration).toBeLessThanOrEqual(601000);
    });
});

describe('Gmail OAuth callback', () => {

    // Test 4
    it('rejects a missing state', async () => {
        const req = createRequest({
            code: 'test-code'
        });

        const res = createResponse();

        await handleCallback(req, res);

        expect(res.redirect).toHaveBeenCalledWith(invalidState);
    });

    // Test 5
    it('rejects a malformed state', async () => {
        const req = createRequest({
            code: 'test-code',
            state: {}
        });

        const res = createResponse();

        await handleCallback(req, res);

        expect(res.redirect).toHaveBeenCalledWith(invalidState);
    });

    // Test 6
    it('rejects a missing authorization code', async () => {
        const req = createRequest({
            state: 'a'.repeat(64)
        });

        const res = createResponse();

        await handleCallback(req, res);

        expect(res.redirect).toHaveBeenCalledWith(
            `${clientUrl}/settings?gmail=error&message=missing_params`
        );
    });
});

describe.skipIf(!process.env.OAUTH_TEST_MONGO_URI)(
    'MongoDB OAuth integration',
    () => {

        beforeAll(async () => {
            const uri = process.env.OAUTH_TEST_MONGO_URI;

            if (!/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri)) {
                throw new Error('Use the local temporary MongoDB server');
            }

            await mongoose.connect(uri, {
                dbName: 'subsentry_oauth_test'
            });

            await OAuthState.init();
            await GmailToken.init();
        });

        afterAll(async () => {
            await mongoose.disconnect();
        });

        beforeEach(() => {
            vi.clearAllMocks();

            vi.stubEnv(
                'TOKEN_ENCRYPTION_KEY',
                'ab'.repeat(32)
            );

            gmailConfig.exchangeCodeForTokens.mockResolvedValue({
                access_token: 'test-access-token',
                refresh_token: 'test-refresh-token'
            });

            gmailConfig.getUserEmail.mockResolvedValue(
                'test@example.com'
            );
        });

        afterEach(() => {
            vi.unstubAllEnvs();
        });

        // Test 7
        it('consumes a valid state only once', async () => {
            const state = gmailConfig.generateState();

            await OAuthState.create({
                state,
                userId: 'replay-test-user'
            });

            const req = createRequest({
                state,
                code: 'test-code'
            });

            const firstResponse = createResponse();
            const secondResponse = createResponse();

            await handleCallback(req, firstResponse);
            await handleCallback(req, secondResponse);

            expect(firstResponse.redirect)
                .toHaveBeenCalledWith(success);

            expect(secondResponse.redirect)
                .toHaveBeenCalledWith(invalidState);

            expect(gmailConfig.exchangeCodeForTokens)
                .toHaveBeenCalledTimes(1);

            expect(await OAuthState.findOne({ state }))
                .toBeNull();
        });

        // Test 8
        it('allows only one concurrent callback to succeed', async () => {
            const state = gmailConfig.generateState();

            await OAuthState.create({
                state,
                userId: 'concurrent-test-user'
            });

            const req = createRequest({
                state,
                code: 'test-code'
            });

            const firstResponse = createResponse();
            const secondResponse = createResponse();

            await Promise.all([
                handleCallback(req, firstResponse),
                handleCallback(req, secondResponse)
            ]);

            const redirects = [
                firstResponse.redirect.mock.calls[0][0],
                secondResponse.redirect.mock.calls[0][0]
            ];

            expect(redirects.sort()).toEqual(
                [success, invalidState].sort()
            );

            expect(gmailConfig.exchangeCodeForTokens)
                .toHaveBeenCalledTimes(1);
        });

        // Test 9
        it('rejects an expired state', async () => {
            const state = gmailConfig.generateState();

            await OAuthState.create({
                state,
                userId: 'expired-test-user',
                expiresAt: new Date(Date.now() - 60000)
            });

            const req = createRequest({
                state,
                code: 'test-code'
            });

            const res = createResponse();

            await handleCallback(req, res);

            expect(res.redirect)
                .toHaveBeenCalledWith(invalidState);

            expect(gmailConfig.exchangeCodeForTokens)
                .not.toHaveBeenCalled();
        });

        // Test 10
        it('accepts state persisted by a separate process', async () => {
            const state = gmailConfig.generateState();

            const script = `
                import mongoose from 'mongoose';
                import { OAuthState } from './src/models/OAuthState.js';

                await mongoose.connect(
                    process.env.OAUTH_TEST_MONGO_URI,
                    { dbName: 'subsentry_oauth_test' }
                );

                try {
                    await OAuthState.create({
                        state: process.argv[1],
                        userId: 'restart-test-user'
                    });
                } finally {
                    await mongoose.disconnect();
                }
            `;

            execFileSync(
                process.execPath,
                ['--input-type=module', '-e', script, state],
                {
                    env: process.env,
                    timeout: 15000
                }
            );

            const req = createRequest({
                state,
                code: 'test-code'
            });

            const res = createResponse();

            await handleCallback(req, res);

            expect(res.redirect)
                .toHaveBeenCalledWith(success);

            expect(await OAuthState.findOne({ state }))
                .toBeNull();
        });

        // Test 11
        it('accepts a valid callback and uses the configured redirect', async () => {
            const state = gmailConfig.generateState();
            const userId = 'successful-test-user';

            await OAuthState.create({
                state,
                userId
            });

            const req = createRequest({
                state,
                code: 'test-code',
                redirect: 'https://example.invalid'
            });

            const res = createResponse();

            await handleCallback(req, res);

            expect(res.redirect)
                .toHaveBeenCalledExactlyOnceWith(success);

            const token = await GmailToken.findOne({ userId });

            expect(token).not.toBeNull();
            expect(token.email).toBe('test@example.com');

            expect(
                gmailConfig.decryptToken(token.accessToken)
            ).toBe('test-access-token');

            expect(
                gmailConfig.decryptToken(token.refreshToken)
            ).toBe('test-refresh-token');

            expect(await OAuthState.findOne({ state }))
                .toBeNull();
        });

        // Test 12
        it('persists state during OAuth initiation', async () => {
            gmailConfig.generateAuthUrl.mockImplementation(
                state => `https://example.invalid/oauth?state=${state}`
            );

            const req = {
                user: { id: 'init-test-user' },
                app: {
                    locals: { clientUrl }
                }
            };

            const res = createResponse();

            await initiateAuth(req, res);

            expect(gmailConfig.generateAuthUrl)
                .toHaveBeenCalledTimes(1);

            const state =
                gmailConfig.generateAuthUrl.mock.calls[0][0];

            expect(state).toMatch(/^[a-f0-9]{64}$/);

            const record = await OAuthState.findOne({ state });

            expect(record).not.toBeNull();
            expect(record.userId).toBe('init-test-user');
            expect(record.expiresAt.getTime())
                .toBeGreaterThan(Date.now());

            expect(res.json).toHaveBeenCalledWith({
                success: true,
                authUrl: `https://example.invalid/oauth?state=${state}`
            });
        });

        // Test 13
        it('creates unique state and TTL indexes', async () => {
            const indexes = await OAuthState.collection.indexes();

            const uniqueIndex = indexes.find(
                index => index.key.state === 1
            );

            const ttlIndex = indexes.find(
                index => index.key.expiresAt === 1
            );

            expect(uniqueIndex).toBeDefined();
            expect(uniqueIndex.unique).toBe(true);

            expect(ttlIndex).toBeDefined();
            expect(ttlIndex.expireAfterSeconds).toBe(0);
        });
    }
);

describe('Additional OAuth state validation', () => {

    // Test 14
    it('rejects a missing state value', () => {
        const record = new OAuthState({
            userId: 'test-user'
        });

        const error = record.validateSync();

        expect(error.errors.state).toBeDefined();
    });
});