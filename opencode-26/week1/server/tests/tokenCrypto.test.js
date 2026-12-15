import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import {
    encryptToken,
    decryptToken,
    getEncryptionKey,
    isLegacyCiphertext,
    validateTokenEncryptionConfig,
} from '../src/config/gmail.config.js';

const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
const ENV_KEY = 'TOKEN_ENCRYPTION_KEY';
const ENV_PREV = 'TOKEN_ENCRYPTION_KEY_PREVIOUS';

const savedEnv = { ...process.env };

beforeEach(() => {
    process.env[ENV_KEY] = KEY_A;
    delete process.env[ENV_PREV];
});

afterEach(() => {
    process.env = { ...savedEnv };
});

/** Build a legacy unversioned ciphertext (iv:tag:cipher) with a given key. */
const legacyEncrypt = (plaintext, keyHex) => {
    const key = Buffer.from(keyHex, 'hex');
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = cipher.update(plaintext, 'utf8', 'hex') + cipher.final('hex');
    return `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${enc}`;
};

describe('token encryption key validation', () => {
    it('throws when TOKEN_ENCRYPTION_KEY is missing', () => {
        delete process.env[ENV_KEY];
        expect(() => getEncryptionKey()).toThrow(/TOKEN_ENCRYPTION_KEY is not set/);
        expect(() => encryptToken('secret')).toThrow(/TOKEN_ENCRYPTION_KEY is not set/);
    });

    it('throws when the key is not 64 hex characters', () => {
        process.env[ENV_KEY] = 'abcd';
        expect(() => getEncryptionKey()).toThrow(/64 hexadecimal/);
    });

    it('throws on 64 non-hex characters instead of silently truncating', () => {
        process.env[ENV_KEY] = 'z'.repeat(64);
        expect(() => getEncryptionKey()).toThrow(/64 hexadecimal/);
    });

    it('throws on 64 hex chars that are not bytes-aligned is impossible; accepts valid 64-hex', () => {
        process.env[ENV_KEY] = KEY_B.toUpperCase();
        expect(getEncryptionKey().length).toBe(32);
    });

    it('validateTokenEncryptionConfig passes with a valid key and no previous key', () => {
        expect(() => validateTokenEncryptionConfig()).not.toThrow();
    });

    it('validateTokenEncryptionConfig throws on malformed PREVIOUS key', () => {
        process.env[ENV_PREV] = 'not-hex';
        expect(() => validateTokenEncryptionConfig()).toThrow(/TOKEN_ENCRYPTION_KEY_PREVIOUS/);
    });
});

describe('encrypt/decrypt round-trip', () => {
    it('encrypts with a v2 version prefix and decrypts back', () => {
        const token = 'ya29.secret-access-token';
        const stored = encryptToken(token);
        expect(stored.startsWith('v2:')).toBe(true);
        expect(isLegacyCiphertext(stored)).toBe(false);
        expect(decryptToken(stored)).toBe(token);
    });

    it('produces different ciphertexts for the same plaintext (random IV)', () => {
        expect(encryptToken('same')).not.toBe(encryptToken('same'));
    });

    it('rejects tampered ciphertext', () => {
        const stored = encryptToken('secret');
        const tampered = stored.slice(0, -2) + (stored.endsWith('00') ? '01' : '00');
        expect(() => decryptToken(tampered)).toThrow();
    });

    it('rejects malformed ciphertext', () => {
        expect(() => decryptToken('garbage')).toThrow(/Invalid encrypted token format/);
    });
});

describe('key rotation', () => {
    it('decrypts a token written under the previous key', () => {
        // Token was encrypted while KEY_A was current.
        const stored = encryptToken('rotating-refresh-token');
        // Rotate: KEY_B becomes current, KEY_A stays as previous.
        process.env[ENV_KEY] = KEY_B;
        process.env[ENV_PREV] = KEY_A;
        expect(decryptToken(stored)).toBe('rotating-refresh-token');
    });

    it('decrypts a legacy unversioned token via the previous key', () => {
        const legacy = legacyEncrypt('legacy-token', KEY_A);
        expect(isLegacyCiphertext(legacy)).toBe(true);
        process.env[ENV_KEY] = KEY_B;
        process.env[ENV_PREV] = KEY_A;
        expect(decryptToken(legacy)).toBe('legacy-token');
    });

    it('still decrypts legacy tokens encrypted under the current key', () => {
        const legacy = legacyEncrypt('current-legacy', KEY_A);
        expect(decryptToken(legacy)).toBe('current-legacy');
    });

    it('fails when no configured key matches', () => {
        const stored = encryptToken('unknown-key-token');
        process.env[ENV_KEY] = KEY_B;
        process.env[ENV_PREV] = 'c'.repeat(64);
        expect(() => decryptToken(stored)).toThrow(/no configured key/);
    });
});
