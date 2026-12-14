import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
    encryptToken,
    decryptToken,
    isLegacyToken,
    reencryptToken,
    validateTokenEncryptionConfig,
} from '../src/config/tokenCrypto.js';

const KEY_A = 'a'.repeat(64); // 32 bytes of 0xaa
const KEY_B = 'b'.repeat(64); // 32 bytes of 0xbb
const ENV_KEYS = ['TOKEN_ENCRYPTION_KEY', 'TOKEN_ENCRYPTION_KEY_PREVIOUS', 'NODE_ENV'];

const savedEnv = {};
beforeEach(() => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    process.env.NODE_ENV = 'test';
});
afterEach(() => {
    for (const k of ENV_KEYS) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
    }
});

const setKeys = (current, previous) => {
    if (current === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
    else process.env.TOKEN_ENCRYPTION_KEY = current;
    if (previous === undefined) delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
    else process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = previous;
};

// Legacy (unversioned) AES-256-GCM ciphertext: iv:authTag:data
const legacyEncrypt = (keyHex, plaintext) => {
    const key = Buffer.from(keyHex, 'hex');
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const data = cipher.update(plaintext, 'utf8', 'hex') + cipher.final('hex');
    return `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${data}`;
};

test('encrypt/decrypt round-trip produces versioned v2 ciphertext', () => {
    setKeys(KEY_A);
    const stored = encryptToken('ya29.secret-access-token');
    assert.ok(stored.startsWith('v2:'));
    assert.equal(decryptToken(stored), 'ya29.secret-access-token');
    assert.equal(isLegacyToken(stored), false);
});

test('missing TOKEN_ENCRYPTION_KEY fails fast', () => {
    setKeys(undefined);
    assert.throws(() => encryptToken('x'), /TOKEN_ENCRYPTION_KEY is required/);
    assert.throws(() => decryptToken('aa'.repeat(16) + ':' + 'bb'.repeat(16) + ':cc'), /TOKEN_ENCRYPTION_KEY is required/);
});

test('malformed keys are rejected (non-hex and wrong length)', () => {
    for (const bad of ['z'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'short', 'gg' + 'a'.repeat(62)]) {
        setKeys(bad);
        assert.throws(() => encryptToken('x'), /64 hexadecimal/);
    }
    setKeys(KEY_A, 'not-hex-at-all');
    process.env.NODE_ENV = 'production';
    assert.throws(() => validateTokenEncryptionConfig(), /64 hexadecimal/);
    process.env.NODE_ENV = 'test';
});

test('legacy ciphertext decrypts with current key when no previous key set', () => {
    setKeys(KEY_A);
    const legacy = legacyEncrypt(KEY_A, 'legacy-token');
    assert.equal(isLegacyToken(legacy), true);
    assert.equal(decryptToken(legacy), 'legacy-token');
});

test('rotation: legacy token encrypted with old key decrypts via TOKEN_ENCRYPTION_KEY_PREVIOUS', () => {
    // Old records were encrypted with KEY_B; server now runs KEY_A
    const legacy = legacyEncrypt(KEY_B, 'old-refresh-token');
    setKeys(KEY_A, KEY_B);
    assert.equal(decryptToken(legacy), 'old-refresh-token');
    // lazy migration path: re-encrypt under current key -> v2 format
    const migrated = reencryptToken(legacy);
    assert.ok(migrated.startsWith('v2:'));
    setKeys(KEY_A); // previous key removed after rotation completes
    assert.equal(decryptToken(migrated), 'old-refresh-token');
});

test('legacy token fails when neither current nor previous key matches', () => {
    const legacy = legacyEncrypt(KEY_B, 'secret');
    setKeys(KEY_A, 'c'.repeat(64));
    assert.throws(() => decryptToken(legacy), /authentication failed/);
});

test('versioned ciphertext is never decrypted with the previous key', () => {
    setKeys(KEY_A);
    const v2 = encryptToken('current-token');
    setKeys(KEY_B, KEY_A); // pretend keys rotated; v2 must fail, not fall back
    assert.throws(() => decryptToken(v2), /authentication failed/);
});

test('tampered ciphertext is rejected', () => {
    setKeys(KEY_A);
    const stored = encryptToken('token');
    const tampered = stored.slice(0, -2) + (stored.endsWith('aa') ? 'bb' : 'aa');
    assert.throws(() => decryptToken(tampered));
    assert.throws(() => decryptToken('v2:not-enough-parts'), /format/);
    assert.throws(() => decryptToken(''), /format/);
});

test('validateTokenEncryptionConfig enforces key at startup', () => {
    setKeys(undefined);
    process.env.NODE_ENV = 'production';
    assert.throws(() => validateTokenEncryptionConfig(), /required/);
    setKeys(KEY_A);
    assert.doesNotThrow(() => validateTokenEncryptionConfig());
    process.env.NODE_ENV = 'test';
    setKeys(undefined);
    assert.doesNotThrow(() => validateTokenEncryptionConfig()); // skipped under test env
});
