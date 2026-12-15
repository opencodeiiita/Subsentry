import { it as test } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    encryptToken,
    decryptToken,
    decryptTokenWithRotation,
    decryptStoredToken,
    validateEncryptionConfig,
} from '../src/config/gmail.config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverRoot = path.resolve(__dirname, '..');

const KEY_V1 = 'a'.repeat(64);
const KEY_V2 = 'b'.repeat(64);
const KEY_V3 = 'c'.repeat(64);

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

const encryptLegacyFormat = (plaintext, hexKey) => {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(hexKey, 'hex'), iv);
    let encrypted = cipher.update(plaintext, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag();
    return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
};

test('missing TOKEN_ENCRYPTION_KEY throws explicit error even if GOOGLE_CLIENT_SECRET is set', () => {
    withEnv(
        {
            TOKEN_ENCRYPTION_KEY: undefined,
            TOKEN_ENCRYPTION_KEY_PREVIOUS: undefined,
            GOOGLE_CLIENT_SECRET: 'some-google-client-secret',
        },
        () => {
            assert.throws(() => validateEncryptionConfig(), /TOKEN_ENCRYPTION_KEY is required/);
            assert.throws(() => encryptToken('secret-token'), /TOKEN_ENCRYPTION_KEY is required/);
        }
    );
});

test('non-hex 64-char TOKEN_ENCRYPTION_KEY fails validation', () => {
    const nonHexKey = 'z'.repeat(64);
    withEnv(
        {
            TOKEN_ENCRYPTION_KEY: nonHexKey,
            TOKEN_ENCRYPTION_KEY_PREVIOUS: undefined,
        },
        () => {
            assert.throws(
                () => validateEncryptionConfig(),
                /TOKEN_ENCRYPTION_KEY must be exactly 64 valid hexadecimal characters/
            );
        }
    );
});

test('wrong-length TOKEN_ENCRYPTION_KEY fails validation', () => {
    for (const badKey of ['ab'.repeat(16), 'a'.repeat(63), 'a'.repeat(66)]) {
        withEnv(
            {
                TOKEN_ENCRYPTION_KEY: badKey,
                TOKEN_ENCRYPTION_KEY_PREVIOUS: undefined,
            },
            () => {
                assert.throws(
                    () => validateEncryptionConfig(),
                    /TOKEN_ENCRYPTION_KEY must be exactly 64 valid hexadecimal characters/
                );
            }
        );
    }
});

test('malformed TOKEN_ENCRYPTION_KEY_PREVIOUS fails validation', () => {
    withEnv(
        {
            TOKEN_ENCRYPTION_KEY: KEY_V2,
            TOKEN_ENCRYPTION_KEY_PREVIOUS: 'not-valid-hex',
        },
        () => {
            assert.throws(
                () => validateEncryptionConfig(),
                /TOKEN_ENCRYPTION_KEY_PREVIOUS must be exactly 64 valid hexadecimal characters/
            );
        }
    );
});

test('TOKEN_ENCRYPTION_KEY is trimmed and accepts upper-case hex', () => {
    const ciphertext = withEnv(
        {
            TOKEN_ENCRYPTION_KEY: KEY_V2,
            TOKEN_ENCRYPTION_KEY_PREVIOUS: undefined,
        },
        () => encryptToken('payload')
    );

    withEnv(
        {
            TOKEN_ENCRYPTION_KEY: `  ${KEY_V2.toUpperCase()}\n`,
            TOKEN_ENCRYPTION_KEY_PREVIOUS: undefined,
        },
        () => {
            validateEncryptionConfig();
            assert.equal(decryptToken(ciphertext), 'payload');
        }
    );
});

test('encryptToken and decryptToken round-trip with v2 versioned prefix', () => {
    withEnv(
        {
            TOKEN_ENCRYPTION_KEY: KEY_V2,
            TOKEN_ENCRYPTION_KEY_PREVIOUS: undefined,
        },
        () => {
            validateEncryptionConfig();
            const plaintext = 'ya29.a0AfH6SMC-example-oauth-token';
            const ciphertext = encryptToken(plaintext);

            assert.ok(ciphertext.startsWith('v2:'));
            assert.equal(ciphertext.split(':').length, 4);
            assert.equal(decryptToken(ciphertext), plaintext);

            const meta = decryptTokenWithRotation(ciphertext);
            assert.equal(meta.plaintext, plaintext);
            assert.equal(meta.rotated, false);
            assert.equal(meta.reencryptedToken, ciphertext);
        }
    );
});

test('v2 tokens with upper-case hex segments decrypt', () => {
    withEnv(
        {
            TOKEN_ENCRYPTION_KEY: KEY_V2,
            TOKEN_ENCRYPTION_KEY_PREVIOUS: undefined,
        },
        () => {
            const ciphertext = encryptToken('payload');
            const [, iv, authTag, encryptedData] = ciphertext.split(':');
            const upperCaseCiphertext = `v2:${iv.toUpperCase()}:${authTag.toUpperCase()}:${encryptedData.toUpperCase()}`;

            assert.notEqual(upperCaseCiphertext, ciphertext);
            assert.equal(decryptToken(upperCaseCiphertext), 'payload');
        }
    );
});

test('malformed stored tokens are rejected with TOKEN_FORMAT_INVALID before any decryption', () => {
    withEnv(
        {
            TOKEN_ENCRYPTION_KEY: KEY_V2,
            TOKEN_ENCRYPTION_KEY_PREVIOUS: undefined,
        },
        () => {
            const [, iv, authTag, encryptedData] = encryptToken('payload').split(':');

            const malformed = {
                'null input': null,
                'numeric input': 12345,
                'empty string': '',
                'a single segment': iv,
                'two segments': `${iv}:${authTag}`,
                'five segments': `v2:${iv}:${authTag}:${encryptedData}:extra`,
                'unknown version': `v3:${iv}:${authTag}:${encryptedData}`,
                'version without payload': `v2:${iv}:${authTag}`,
                'non-hex IV': `v2:${'z'.repeat(32)}:${authTag}:${encryptedData}`,
                'short IV': `v2:${iv.slice(2)}:${authTag}:${encryptedData}`,
                'non-hex auth tag': `v2:${iv}:${'z'.repeat(32)}:${encryptedData}`,
                'long auth tag': `v2:${iv}:${authTag}aa:${encryptedData}`,
                'non-hex ciphertext': `v2:${iv}:${authTag}:${encryptedData}zz`,
                'odd-length ciphertext': `v2:${iv}:${authTag}:${encryptedData}a`,
            };

            for (const [label, token] of Object.entries(malformed)) {
                assert.throws(
                    () => decryptToken(token),
                    { name: 'TokenDecryptionError', code: 'TOKEN_FORMAT_INVALID' },
                    label
                );
            }
        }
    );
});

test('rotates legacy unversioned iv:tag:cipher encrypted with TOKEN_ENCRYPTION_KEY_PREVIOUS', () => {
    const plaintext = '1//0g-legacy-refresh-token';
    const legacyCiphertext = encryptLegacyFormat(plaintext, KEY_V1);

    withEnv(
        {
            TOKEN_ENCRYPTION_KEY: KEY_V2,
            TOKEN_ENCRYPTION_KEY_PREVIOUS: KEY_V1,
        },
        () => {
            assert.equal(decryptToken(legacyCiphertext), plaintext);

            const result = decryptTokenWithRotation(legacyCiphertext);
            assert.equal(result.plaintext, plaintext);
            assert.equal(result.rotated, true);
            assert.ok(result.reencryptedToken.startsWith('v2:'));

            // Re-encrypted token decrypts cleanly without the previous key
            withEnv({ TOKEN_ENCRYPTION_KEY_PREVIOUS: undefined }, () => {
                assert.equal(decryptToken(result.reencryptedToken), plaintext);
            });
        }
    );
});

test('rotates v2 ciphertext encrypted with TOKEN_ENCRYPTION_KEY_PREVIOUS', () => {
    let oldV2Ciphertext;
    withEnv(
        {
            TOKEN_ENCRYPTION_KEY: KEY_V1,
            TOKEN_ENCRYPTION_KEY_PREVIOUS: undefined,
        },
        () => {
            oldV2Ciphertext = encryptToken('refresh-token-v1');
        }
    );

    withEnv(
        {
            TOKEN_ENCRYPTION_KEY: KEY_V2,
            TOKEN_ENCRYPTION_KEY_PREVIOUS: KEY_V1,
        },
        () => {
            const result = decryptTokenWithRotation(oldV2Ciphertext);
            assert.equal(result.plaintext, 'refresh-token-v1');
            assert.equal(result.rotated, true);
            assert.ok(result.reencryptedToken.startsWith('v2:'));

            withEnv({ TOKEN_ENCRYPTION_KEY_PREVIOUS: undefined }, () => {
                assert.equal(decryptToken(result.reencryptedToken), 'refresh-token-v1');
            });
        }
    );
});

test('legacy unversioned ciphertext under the current key is re-encrypted without a previous key', () => {
    const legacyCiphertext = encryptLegacyFormat('legacy-under-current-key', KEY_V2);

    withEnv(
        {
            TOKEN_ENCRYPTION_KEY: KEY_V2,
            TOKEN_ENCRYPTION_KEY_PREVIOUS: undefined,
        },
        () => {
            const result = decryptTokenWithRotation(legacyCiphertext);

            assert.equal(result.plaintext, 'legacy-under-current-key');
            assert.equal(result.rotated, true);
            assert.ok(result.reencryptedToken.startsWith('v2:'));
            assert.equal(decryptToken(result.reencryptedToken), 'legacy-under-current-key');
        }
    );
});

test('legacy ciphertext from the removed sha256(GOOGLE_CLIENT_SECRET) fallback is read once that key is TOKEN_ENCRYPTION_KEY_PREVIOUS', () => {
    const clientSecret = 'some-google-client-secret';
    // The expression the removed fallback used to derive its key
    const derivedKey = crypto.createHash('sha256').update(clientSecret).digest('hex');
    const legacyCiphertext = encryptLegacyFormat('legacy-refresh-token', derivedKey);

    withEnv(
        {
            TOKEN_ENCRYPTION_KEY: KEY_V2,
            TOKEN_ENCRYPTION_KEY_PREVIOUS: derivedKey,
            GOOGLE_CLIENT_SECRET: clientSecret,
        },
        () => {
            validateEncryptionConfig();
            assert.equal(decryptToken(legacyCiphertext), 'legacy-refresh-token');
        }
    );
});

test('ciphertext under a key that is neither current nor previous raises TOKEN_DECRYPT_FAILED', () => {
    const orphanCiphertext = withEnv(
        {
            TOKEN_ENCRYPTION_KEY: KEY_V3,
            TOKEN_ENCRYPTION_KEY_PREVIOUS: undefined,
        },
        () => encryptToken('orphaned-token')
    );

    for (const previousKey of [undefined, KEY_V1]) {
        const label = previousKey ? 'with a previous key' : 'without a previous key';
        withEnv(
            {
                TOKEN_ENCRYPTION_KEY: KEY_V2,
                TOKEN_ENCRYPTION_KEY_PREVIOUS: previousKey,
            },
            () => {
                assert.throws(
                    () => decryptToken(orphanCiphertext),
                    { name: 'TokenDecryptionError', code: 'TOKEN_DECRYPT_FAILED' },
                    label
                );
                assert.throws(
                    () => decryptTokenWithRotation(orphanCiphertext),
                    { code: 'TOKEN_DECRYPT_FAILED' },
                    label
                );
            }
        );
    }
});

test('tampered ciphertext fails decryption even when previous key is configured', () => {
    withEnv(
        {
            TOKEN_ENCRYPTION_KEY: KEY_V2,
            TOKEN_ENCRYPTION_KEY_PREVIOUS: KEY_V1,
        },
        () => {
            const ciphertext = encryptToken('sensitive-token');
            const parts = ciphertext.split(':');
            parts[3] = '00'.repeat(parts[3].length / 2);
            const tampered = parts.join(':');

            assert.throws(() => decryptToken(tampered), { code: 'TOKEN_DECRYPT_FAILED' });
        }
    );
});

test('decryptStoredToken re-encrypts and saves tokens stored under a previous key or in the legacy format', async () => {
    const previousKeyCiphertext = withEnv(
        {
            TOKEN_ENCRYPTION_KEY: KEY_V1,
            TOKEN_ENCRYPTION_KEY_PREVIOUS: undefined,
        },
        () => encryptToken('under-previous-key')
    );

    const storedTokens = [
        ['encrypted with the previous key', previousKeyCiphertext],
        ['stored in the legacy format', encryptLegacyFormat('under-previous-key', KEY_V1)],
    ];

    for (const [label, storedToken] of storedTokens) {
        let saves = 0;
        const gmailToken = {
            accessToken: storedToken,
            save: async () => {
                saves += 1;
            },
        };

        await withEnv(
            {
                TOKEN_ENCRYPTION_KEY: KEY_V2,
                TOKEN_ENCRYPTION_KEY_PREVIOUS: KEY_V1,
            },
            async () => {
                assert.equal(await decryptStoredToken(gmailToken, 'accessToken'), 'under-previous-key', label);
                assert.ok(gmailToken.accessToken.startsWith('v2:'), label);
                assert.notEqual(gmailToken.accessToken, storedToken, label);
                assert.equal(saves, 1, label);

                // The record no longer needs the previous key, and is left alone from now on
                withEnv({ TOKEN_ENCRYPTION_KEY_PREVIOUS: undefined }, () => {
                    assert.equal(decryptToken(gmailToken.accessToken), 'under-previous-key', label);
                });
                assert.equal(await decryptStoredToken(gmailToken, 'accessToken'), 'under-previous-key', label);
                assert.equal(saves, 1, label);
            }
        );
    }
});

test('decryptStoredToken leaves a token under the current key untouched', async () => {
    let saves = 0;
    const gmailToken = {
        accessToken: withEnv({ TOKEN_ENCRYPTION_KEY: KEY_V2 }, () => encryptToken('under-current-key')),
        save: async () => {
            saves += 1;
        },
    };

    await withEnv(
        {
            TOKEN_ENCRYPTION_KEY: KEY_V2,
            TOKEN_ENCRYPTION_KEY_PREVIOUS: KEY_V1,
        },
        async () => {
            assert.equal(await decryptStoredToken(gmailToken, 'accessToken'), 'under-current-key');
            assert.equal(saves, 0);
        }
    );
});

test('decryptStoredToken keeps a token that no key can decrypt and does not save', async () => {
    const orphanCiphertext = withEnv(
        {
            TOKEN_ENCRYPTION_KEY: KEY_V3,
            TOKEN_ENCRYPTION_KEY_PREVIOUS: undefined,
        },
        () => encryptToken('orphaned-token')
    );
    let saves = 0;
    const gmailToken = {
        accessToken: orphanCiphertext,
        save: async () => {
            saves += 1;
        },
    };

    await withEnv(
        {
            TOKEN_ENCRYPTION_KEY: KEY_V2,
            TOKEN_ENCRYPTION_KEY_PREVIOUS: KEY_V1,
        },
        async () => {
            await assert.rejects(decryptStoredToken(gmailToken, 'accessToken'), { code: 'TOKEN_DECRYPT_FAILED' });
            assert.equal(gmailToken.accessToken, orphanCiphertext);
            assert.equal(saves, 0);
        }
    );
});

test('server refuses to start when TOKEN_ENCRYPTION_KEY is missing or malformed', () => {
    const serverEntry = path.join(serverRoot, 'src', 'server.js');
    // server.js loads .env from the working directory, so start it from an empty one
    const isolatedCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'subsentry-server-test-'));
    const childEnv = {
        ...process.env,
        MONGO_URI: 'mongodb://127.0.0.1:27017/subsentry_test',
        NODE_ENV: 'production',
    };
    delete childEnv.TOKEN_ENCRYPTION_KEY;
    delete childEnv.TOKEN_ENCRYPTION_KEY_PREVIOUS;
    delete childEnv.SKIP_STARTUP_VALIDATION;

    const runServer = (env) => spawnSync(process.execPath, [serverEntry], {
        cwd: isolatedCwd,
        env,
        encoding: 'utf8',
        timeout: 15000,
    });

    try {
        const missingResult = runServer(childEnv);
        assert.ifError(missingResult.error);
        assert.notEqual(missingResult.status, 0);
        assert.match(missingResult.stderr, /TOKEN_ENCRYPTION_KEY is required/);
        assert.doesNotMatch(missingResult.stderr, /MongoDB/);

        const malformedResult = runServer({ ...childEnv, TOKEN_ENCRYPTION_KEY: 'z'.repeat(64) });
        assert.ifError(malformedResult.error);
        assert.notEqual(malformedResult.status, 0);
        assert.match(malformedResult.stderr, /64 valid hexadecimal characters/);
        assert.doesNotMatch(malformedResult.stderr, /MongoDB/);
    } finally {
        fs.rmSync(isolatedCwd, { recursive: true, force: true });
    }
});
