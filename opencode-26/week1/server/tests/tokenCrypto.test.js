import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
    encryptToken,
    decryptToken,
    decryptTokenWithRotation,
    validateEncryptionConfig,
    rotateStoredTokens,
} from '../src/config/gmail.config.js';

const currentKey = crypto.randomBytes(32).toString('hex');
const previousKey = crypto.randomBytes(32).toString('hex');

const originalCurrent = process.env.TOKEN_ENCRYPTION_KEY;
const originalPrevious = process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;

beforeEach(() => {
    process.env.TOKEN_ENCRYPTION_KEY = currentKey;
    delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
});

afterEach(() => {
    if (originalCurrent === undefined) {
        delete process.env.TOKEN_ENCRYPTION_KEY;
    } else {
        process.env.TOKEN_ENCRYPTION_KEY = originalCurrent;
    }

    if (originalPrevious === undefined) {
        delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
    } else {
        process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = originalPrevious;
    }
});

test('accepts a valid encryption key', () => {
    assert.doesNotThrow(validateEncryptionConfig);
});

test('rejects missing encryption key', () => {
    delete process.env.TOKEN_ENCRYPTION_KEY;
    assert.throws(validateEncryptionConfig, /TOKEN_ENCRYPTION_KEY/);
});

test('rejects incorrect key lengths', () => {
    for (const length of [0, 32, 63, 65, 128]) {
        process.env.TOKEN_ENCRYPTION_KEY = 'a'.repeat(length);
        assert.throws(validateEncryptionConfig);
    }
});

test('rejects non-hexadecimal keys', () => {
    process.env.TOKEN_ENCRYPTION_KEY = 'z'.repeat(64);
    assert.throws(validateEncryptionConfig);
});

test('rejects malformed previous key', () => {
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = 'invalid';
    assert.throws(
        validateEncryptionConfig,
        /TOKEN_ENCRYPTION_KEY_PREVIOUS/
    );
});

test('encrypts and decrypts a token', () => {
    const token = 'test-access-token';
    const encrypted = encryptToken(token);

    assert.notEqual(encrypted, token);
    assert.equal(decryptToken(encrypted), token);
});

test('uses a unique IV for each encryption', () => {
    const token = 'test-token';
    assert.notEqual(encryptToken(token), encryptToken(token));
});

test('decrypts legacy tokens using previous key', () => {
    process.env.TOKEN_ENCRYPTION_KEY = previousKey;
    const encrypted = encryptToken('legacy-token');

    process.env.TOKEN_ENCRYPTION_KEY = currentKey;
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = previousKey;

    assert.deepEqual(decryptTokenWithRotation(encrypted), {
        token: 'legacy-token',
        needsRotation: true,
    });
});

test('rejects old ciphertext without previous key', () => {
    process.env.TOKEN_ENCRYPTION_KEY = previousKey;
    const encrypted = encryptToken('legacy-token');

    process.env.TOKEN_ENCRYPTION_KEY = currentKey;

    assert.throws(() => decryptToken(encrypted));
});

test('rejects malformed ciphertext', () => {
    assert.throws(() => decryptToken('invalid'));
    assert.throws(() => decryptToken(null));
});

test('rejects tampered authentication tag', () => {
    const parts = encryptToken('test-token').split(':');

    parts[1] =
        (parts[1][0] === '0' ? '1' : '0') +
        parts[1].slice(1);

    assert.throws(() => decryptToken(parts.join(':')));
});

test('rotates stored access and refresh tokens', async () => {
    process.env.TOKEN_ENCRYPTION_KEY = previousKey;

    let saveCount = 0;

    const record = {
        accessToken: encryptToken('access-token'),
        refreshToken: encryptToken('refresh-token'),
        _id: 'test-record',
        constructor: {
            async updateOne(filter, update) {
                assert.equal(filter._id, 'test-record');
                assert.equal(filter.accessToken, record.accessToken);
                assert.equal(filter.refreshToken, record.refreshToken);
                assert.ok(update.$set.accessToken);
                assert.ok(update.$set.refreshToken);
                saveCount++;
                return { matchedCount: 1, modifiedCount: 1 };
            },
        },
    };

    process.env.TOKEN_ENCRYPTION_KEY = currentKey;
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = previousKey;

    assert.equal(await rotateStoredTokens(record), true);
    assert.equal(saveCount, 1);

    assert.equal(await rotateStoredTokens(record), false);
    assert.equal(saveCount, 1);

    delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;

    assert.equal(decryptToken(record.accessToken), 'access-token');
    assert.equal(decryptToken(record.refreshToken), 'refresh-token');
});

test('does not rewrite tokens already using current key', async () => {
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = previousKey;

    const record = {
        accessToken: encryptToken('access-token'),
        refreshToken: encryptToken('refresh-token'),
        async save() {
            assert.fail('Current tokens must not be rewritten');
        },
    };

    assert.equal(await rotateStoredTokens(record), false);
});

test('rejects rotation when stored tokens changed concurrently', async () => {
    process.env.TOKEN_ENCRYPTION_KEY = previousKey;

    const record = {
        _id: 'concurrent-record',
        accessToken: encryptToken('access-token'),
        refreshToken: encryptToken('refresh-token'),
        constructor: {
            async updateOne() {
                return {
                    matchedCount: 0,
                    modifiedCount: 0,
                };
            },
        },
    };

    const originalAccess = record.accessToken;
    const originalRefresh = record.refreshToken;

    process.env.TOKEN_ENCRYPTION_KEY = currentKey;
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = previousKey;

    await assert.rejects(
        rotateStoredTokens(record),
        /changed during rotation/
    );

    assert.equal(record.accessToken, originalAccess);
    assert.equal(record.refreshToken, originalRefresh);
});

test('supports mixed current and previous key tokens', async () => {
    process.env.TOKEN_ENCRYPTION_KEY = previousKey;
    const oldRefresh = encryptToken('refresh-token');

    process.env.TOKEN_ENCRYPTION_KEY = currentKey;
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = previousKey;

    const currentAccess = encryptToken('access-token');

    const record = {
        _id: 'mixed-record',
        accessToken: currentAccess,
        refreshToken: oldRefresh,
        constructor: {
            async updateOne(filter, update) {
                assert.equal(filter.accessToken, currentAccess);
                assert.equal(filter.refreshToken, oldRefresh);
                assert.equal(update.$set.accessToken, undefined);
                assert.ok(update.$set.refreshToken);

                return {
                    matchedCount: 1,
                    modifiedCount: 1,
                };
            },
        },
    };

    assert.equal(await rotateStoredTokens(record), true);
    assert.equal(record.accessToken, currentAccess);

    delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;

    assert.equal(
        decryptToken(record.refreshToken),
        'refresh-token'
    );
});
