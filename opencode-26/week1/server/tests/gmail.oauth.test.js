import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import {
    OAuthState,
    OAUTH_STATE_TTL_MS,
} from '../src/models/OAuthState.js';

import { GmailToken } from '../src/models/GmailToken.js';

import {
    generateState,
    generateAuthUrl,
    exchangeCodeForTokens,
} from '../src/config/gmail.config.js';

import {
    initiateAuth,
    handleCallback,
} from '../src/controllers/gmail.controller.js';

vi.mock('../src/models/GmailToken.js', () => ({
    GmailToken: {
        findOneAndUpdate: vi.fn(),
    },
}));

vi.mock('../src/config/gmail.config.js', () => ({
    generateState: vi.fn(),
    generateAuthUrl: vi.fn(),
    exchangeCodeForTokens: vi.fn(),
    getUserEmail: vi.fn().mockResolvedValue('test@example.com'),
    encryptToken: vi.fn((value) => `encrypted-${value}`),
    decryptToken: vi.fn(),
    refreshAccessToken: vi.fn(),
}));

vi.mock('../src/services/emailFetcher.js', () => ({
    fetchTransactionalEmails: vi.fn(),
}));

vi.mock('../src/services/emailParser.js', () => ({
    parseEmails: vi.fn(),
    parseAndGroupByService: vi.fn(),
}));

vi.mock('../src/services/subscriptionSaver.js', () => ({
    saveEmailSubscriptions: vi.fn(),
    saveCandidates: vi.fn(),
}));

const STATE = 'a'.repeat(64);
const CLIENT_URL = 'http://localhost:3000';

function request(query = {}, user = { id: 'user-123' }) {
    return {
        query,
        user,
        app: {
            locals: { clientUrl: CLIENT_URL },
        },
    };
}

function response() {
    const res = {
        status: vi.fn(),
        json: vi.fn(),
        redirect: vi.fn(),
    };

    res.status.mockReturnValue(res);
    return res;
}

describe('Gmail OAuth durable state', () => {
    let records;

    beforeEach(() => {
        vi.clearAllMocks();
        records = new Map();

        generateState.mockReturnValue(STATE);
        generateAuthUrl.mockReturnValue(
            'https://example.com/oauth'
        );

        exchangeCodeForTokens.mockResolvedValue({
            access_token: 'test-access',
            refresh_token: 'test-refresh',
            expiry_date: 3600000,
        });

        GmailToken.findOneAndUpdate.mockResolvedValue({});

        vi.spyOn(OAuthState, 'create')
            .mockImplementation(async (record) => {
                records.set(record.state, record);
                return record;
            });

        vi.spyOn(OAuthState, 'findOneAndDelete')
            .mockImplementation(async (filter) => {
                const record = records.get(filter.state);

                if (!record ||
                    record.expiresAt <= filter.expiresAt.$gt) {
                    return null;
                }

                records.delete(filter.state);
                return record;
            });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    async function createState() {
        await initiateAuth(request(), response());
    }

    it('defines unique state and TTL indexes', () => {
        const indexes = OAuthState.schema.indexes();

        expect(indexes).toEqual(
            expect.arrayContaining([
                [
                    { state: 1 },
                    expect.objectContaining({ unique: true }),
                ],
                [
                    { expiresAt: 1 },
                    expect.objectContaining({
                        expireAfterSeconds: 0,
                    }),
                ],
            ])
        );
    });

    it('stores the authenticated user and expiry', async () => {
        const before = Date.now();
        const res = response();

        await initiateAuth(request(), res);

        expect(OAuthState.create).toHaveBeenCalledWith({
            state: STATE,
            userId: 'user-123',
            expiresAt: expect.any(Date),
        });

        const expiry = records.get(STATE).expiresAt.getTime();

        expect(expiry).toBeGreaterThanOrEqual(
            before + OAUTH_STATE_TTL_MS
        );

        expect(res.json).toHaveBeenCalledWith({
            success: true,
            authUrl: 'https://example.com/oauth',
        });
    });

    it('rejects unauthenticated initiation', async () => {
        const res = response();

        await initiateAuth(request({}, null), res);

        expect(res.status).toHaveBeenCalledWith(401);
        expect(OAuthState.create).not.toHaveBeenCalled();
    });

    it('accepts a valid stored state', async () => {
        await createState();

        const res = response();

        await handleCallback(
            request({ code: 'valid-code', state: STATE }),
            res
        );

        expect(exchangeCodeForTokens)
            .toHaveBeenCalledTimes(1);

        expect(GmailToken.findOneAndUpdate)
            .toHaveBeenCalledWith(
                { userId: 'user-123' },
                expect.any(Object),
                expect.any(Object)
            );

        expect(res.redirect).toHaveBeenCalledWith(
            `${CLIENT_URL}/settings?gmail=success`
        );
    });

    it('rejects an expired state', async () => {
        await createState();

        records.get(STATE).expiresAt =
            new Date(Date.now() - 1000);

        const res = response();

        await handleCallback(
            request({ code: 'test-code', state: STATE }),
            res
        );

        expect(res.redirect).toHaveBeenCalledWith(
            `${CLIENT_URL}/settings?gmail=error&message=invalid_state`
        );

        expect(exchangeCodeForTokens)
            .not.toHaveBeenCalled();
    });

    it('rejects replay of a consumed state', async () => {
        await createState();

        const query = {
            code: 'test-code',
            state: STATE,
        };

        await handleCallback(request(query), response());

        const replay = response();

        await handleCallback(request(query), replay);

        expect(exchangeCodeForTokens)
            .toHaveBeenCalledTimes(1);

        expect(replay.redirect).toHaveBeenCalledWith(
            `${CLIENT_URL}/settings?gmail=error&message=invalid_state`
        );
    });

    it('allows only one concurrent callback', async () => {
        await createState();

        const query = {
            code: 'test-code',
            state: STATE,
        };

        const first = response();
        const second = response();

        await Promise.all([
            handleCallback(request(query), first),
            handleCallback(request(query), second),
        ]);

        expect(exchangeCodeForTokens)
            .toHaveBeenCalledTimes(1);

        const redirects = [
            first.redirect.mock.calls[0][0],
            second.redirect.mock.calls[0][0],
        ];

        expect(redirects).toContain(
            `${CLIENT_URL}/settings?gmail=success`
        );

        expect(redirects).toContain(
            `${CLIENT_URL}/settings?gmail=error&message=invalid_state`
        );
    });

    it.each([undefined, '', {}, ['invalid']])(
        'rejects malformed or missing state: %s',
        async (state) => {
            const res = response();

            await handleCallback(
                request({ code: 'test-code', state }),
                res
            );

            expect(res.redirect).toHaveBeenCalledWith(
                `${CLIENT_URL}/settings?gmail=error&message=invalid_state`
            );

            expect(OAuthState.findOneAndDelete)
                .not.toHaveBeenCalled();
        }
    );

    it('fails safely when the state store is unavailable', async () => {
        OAuthState.create.mockRejectedValueOnce(
            new Error('Database unavailable')
        );

        const res = response();

        await initiateAuth(request(), res);

        expect(res.status).toHaveBeenCalledWith(500);
    });
});
import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { beforeAll, afterAll } from 'vitest';

describe.skipIf(!process.env.OAUTH_TEST_MONGO_URI)(
    'Real MongoDB OAuth integration',
    () => {
        let dbName;

        beforeAll(async () => {
            const uri = process.env.OAUTH_TEST_MONGO_URI;

            if (!/^mongodb:\/\/127\.0\.0\.1:\d+\/?$/.test(uri)) {
                throw new Error('Use a disposable local MongoDB instance');
            }

            dbName = 'oauth_test_' + randomUUID().replace(/-/g, '');

            await mongoose.connect(uri, {
                dbName,
                serverSelectionTimeoutMS: 5000,
            });

            await OAuthState.init();
        }, 20000);

        afterAll(async () => {
            try {
                if (
                    mongoose.connection.readyState === 1 &&
                    mongoose.connection.name === dbName
                ) {
                    await mongoose.connection.dropDatabase();
                }
            } finally {
                await mongoose.disconnect();
            }
        });

        beforeEach(() => {
            vi.clearAllMocks();

            generateState.mockReturnValue(STATE);
            generateAuthUrl.mockReturnValue('https://example.com/oauth');

            exchangeCodeForTokens.mockResolvedValue({
                access_token: 'test-access',
                refresh_token: 'test-refresh',
                expiry_date: 3600000,
            });

            GmailToken.findOneAndUpdate.mockResolvedValue({});
        });

        it('consumes state persisted by a separate process', async () => {
            const state = 'b'.repeat(64);

            execFileSync(process.execPath, [
                '--input-type=module',
                '-e',
                `
                import mongoose from 'mongoose';
                import { OAuthState } from './src/models/OAuthState.js';

                await mongoose.connect(
                    process.env.OAUTH_TEST_MONGO_URI,
                    { dbName: process.env.OAUTH_TEST_DB }
                );

                await OAuthState.create({
                    state: process.env.OAUTH_TEST_STATE,
                    userId: 'restart-test-user',
                });

                await mongoose.disconnect();
                `,
            ], {
                cwd: process.cwd(),
                env: {
                    ...process.env,
                    OAUTH_TEST_DB: dbName,
                    OAUTH_TEST_STATE: state,
                },
                timeout: 15000,
            });

            const res = response();

            await handleCallback(
                request({ code: 'test-code', state }),
                res
            );

            expect(res.redirect).toHaveBeenCalledWith(
                `${CLIENT_URL}/settings?gmail=success`
            );

            expect(await OAuthState.findOne({ state })).toBeNull();

            expect(GmailToken.findOneAndUpdate).toHaveBeenCalledWith(
                { userId: 'restart-test-user' },
                expect.any(Object),
                expect.any(Object)
            );
        }, 20000);

        it('permits only one concurrent callback and rejects replay', async () => {
            await initiateAuth(request(), response());

            const stored = await OAuthState.findOne({ state: STATE });

            expect(stored.userId).toBe('user-123');
            expect(stored.expiresAt.getTime()).toBeGreaterThan(Date.now());

            const query = { code: 'test-code', state: STATE };
            const first = response();
            const second = response();

            await Promise.all([
                handleCallback(request(query), first),
                handleCallback(request(query), second),
            ]);

            const redirects = [
                first.redirect.mock.calls[0][0],
                second.redirect.mock.calls[0][0],
            ];

            expect(redirects).toContain(
                `${CLIENT_URL}/settings?gmail=success`
            );

            expect(redirects).toContain(
                `${CLIENT_URL}/settings?gmail=error&message=invalid_state`
            );

            const replay = response();
            await handleCallback(request(query), replay);

            expect(replay.redirect).toHaveBeenCalledWith(
                `${CLIENT_URL}/settings?gmail=error&message=invalid_state`
            );

            expect(exchangeCodeForTokens).toHaveBeenCalledTimes(1);
        });

        it('rejects expired state stored in MongoDB', async () => {
            const state = 'c'.repeat(64);

            await OAuthState.create({
                state,
                userId: 'user-123',
                expiresAt: new Date(Date.now() - 1000),
            });

            const res = response();

            await handleCallback(
                request({ code: 'test-code', state }),
                res
            );

            expect(res.redirect).toHaveBeenCalledWith(
                `${CLIENT_URL}/settings?gmail=error&message=invalid_state`
            );

            expect(exchangeCodeForTokens).not.toHaveBeenCalled();
        });
    }
);