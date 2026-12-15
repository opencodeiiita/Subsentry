import { it as test } from 'vitest';
import assert from 'node:assert/strict';
import { encryptToken } from '../src/config/gmail.config.js';
import { GmailToken } from '../src/models/GmailToken.js';
import { getStatus } from '../src/controllers/gmail.controller.js';
import { fetchTransactionalEmails } from '../src/services/emailFetcher.js';

const KEY_V1 = 'a'.repeat(64);
const KEY_V2 = 'b'.repeat(64);
const KEY_V3 = 'c'.repeat(64);

const ROTATED_ENV = {
    TOKEN_ENCRYPTION_KEY: KEY_V2,
    TOKEN_ENCRYPTION_KEY_PREVIOUS: KEY_V1,
};

const withEnv = (overrides, fn) => {
    const previous = {};
    const setEnv = (key, value) => {
        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    };

    for (const key of Object.keys(overrides)) {
        previous[key] = process.env[key];
        setEnv(key, overrides[key]);
    }

    const restore = () => {
        for (const key of Object.keys(overrides)) {
            setEnv(key, previous[key]);
        }
    };

    try {
        const result = fn();
        // Keep the overridden values in place until an async body has finished
        return result instanceof Promise ? result.finally(restore) : result;
    } catch (error) {
        restore();
        throw error;
    }
};

// Collects everything written to the console while fn runs
const captureLogs = async (fn) => {
    const original = { log: console.log, warn: console.warn, error: console.error };
    const entries = [];
    const record = (level) => (...args) => {
        entries.push({ level, text: args.map(String).join(' ') });
    };

    console.log = record('log');
    console.warn = record('warn');
    console.error = record('error');

    try {
        await fn();
    } finally {
        Object.assign(console, original);
    }

    return entries;
};

// Encrypts with KEY_V3, which is neither the current nor the previous key in these tests
const encryptUndecryptable = (plaintext) =>
    withEnv(
        {
            TOKEN_ENCRYPTION_KEY: KEY_V3,
            TOKEN_ENCRYPTION_KEY_PREVIOUS: undefined,
        },
        () => encryptToken(plaintext)
    );

// Stands in for the database: every lookup returns one GmailToken record and
// deletions are counted instead of performed
const withStoredToken = async (tokens, { expired }, fn) => {
    const statics = ['findOne', 'deleteOne'];
    const originals = statics.map((name) => [name, Object.getOwnPropertyDescriptor(GmailToken, name)]);
    const record = {
        userId: 'user_1',
        email: 'user@example.com',
        ...tokens,
        // An hour ahead clears the fetcher's five minute refresh buffer as well
        expiresAt: new Date(Date.now() + (expired ? -60 : 3600) * 1000),
        save: async () => {},
    };
    const calls = { deleted: 0 };

    GmailToken.findOne = async () => record;
    GmailToken.deleteOne = async () => {
        calls.deleted += 1;
        return { deletedCount: 1 };
    };

    try {
        await fn(calls);
    } finally {
        for (const [name, descriptor] of originals) {
            if (descriptor) {
                Object.defineProperty(GmailToken, name, descriptor);
            } else {
                delete GmailToken[name];
            }
        }
    }
};

const createMockRes = () => {
    const res = {
        statusCode: 200,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(data) {
            this.body = data;
            return this;
        },
    };
    return res;
};

test('email fetching keeps tokens that no key can decrypt, on both the refresh and the read path', async () => {
    const tokens = {
        accessToken: await encryptUndecryptable('access-token'),
        refreshToken: await encryptUndecryptable('refresh-token'),
    };

    for (const [path, expired] of [['refresh path', true], ['read path', false]]) {
        await withEnv(ROTATED_ENV, () =>
            withStoredToken(tokens, { expired }, async (calls) => {
                const logs = await captureLogs(() =>
                    assert.rejects(fetchTransactionalEmails('user_1'), { code: 'TOKEN_DECRYPT_FAILED' }, path)
                );

                assert.equal(calls.deleted, 0, path);

                const errors = logs.filter((entry) => entry.level === 'error');
                assert.equal(errors.length, 1, path);
                assert.match(errors[0].text, /Stored token for user user_1 could not be decrypted/, path);
                assert.ok(!errors[0].text.includes(tokens.accessToken), path);
                assert.ok(!errors[0].text.includes(tokens.refreshToken), path);
            })
        );
    }
});

test('email fetching still discards a malformed stored token', async () => {
    const tokens = { accessToken: 'iv:authTag', refreshToken: 'iv:authTag' };

    for (const [path, expired] of [['refresh path', true], ['read path', false]]) {
        await withEnv(ROTATED_ENV, () =>
            withStoredToken(tokens, { expired }, async (calls) => {
                await captureLogs(() =>
                    assert.rejects(fetchTransactionalEmails('user_1'), /reconnect Gmail/, path)
                );

                assert.equal(calls.deleted, 1, path);
            })
        );
    }
});

test('the connection status check keeps a token that no key can decrypt and fails with a 500', async () => {
    const refreshToken = await encryptUndecryptable('refresh-token');

    await withEnv(ROTATED_ENV, () =>
        withStoredToken({ refreshToken }, { expired: true }, async (calls) => {
            const res = createMockRes();
            const logs = await captureLogs(() => getStatus({ user: { id: 'user_1' } }, res));

            assert.equal(calls.deleted, 0);
            assert.equal(res.statusCode, 500);
            assert.deepEqual(res.body, { success: false, error: 'Failed to get Gmail status' });

            const errors = logs.filter((entry) => entry.level === 'error');
            assert.equal(errors.length, 1);
            assert.match(errors[0].text, /Stored token for user user_1 could not be decrypted/);
            assert.ok(!errors[0].text.includes(refreshToken));
        })
    );
});

test('the connection status check still discards a malformed stored token and asks to reconnect', async () => {
    await withEnv(ROTATED_ENV, () =>
        withStoredToken({ refreshToken: 'iv:authTag' }, { expired: true }, async (calls) => {
            const res = createMockRes();
            await captureLogs(() => getStatus({ user: { id: 'user_1' } }, res));

            assert.equal(calls.deleted, 1);
            assert.equal(res.statusCode, 200);
            assert.deepEqual(res.body, {
                success: true,
                connected: false,
                message: 'Token expired, please reconnect',
            });
        })
    );
});
