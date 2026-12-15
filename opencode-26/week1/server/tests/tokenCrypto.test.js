import crypto from 'crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    encryptToken,
    decryptToken,
    decryptTokenWithStatus,
    reEncryptIfStale,
    validateEncryptionConfig,
} from '../src/config/gmail.config.js';

const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
const saved = {};

// Builds a token in the old iv:tag:data format with the given key.
const legacyEncrypt = (token, hexKey) => {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(hexKey, 'hex'), iv);
    const data = cipher.update(token, 'utf8', 'hex') + cipher.final('hex');
    return `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${data}`;
};

beforeEach(() => {
    saved.current = process.env.TOKEN_ENCRYPTION_KEY;
    saved.previous = process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
    process.env.TOKEN_ENCRYPTION_KEY = KEY_A;
    delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
});

afterEach(() => {
    for (const [name, value] of [['TOKEN_ENCRYPTION_KEY', saved.current], ['TOKEN_ENCRYPTION_KEY_PREVIOUS', saved.previous]]) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
});

describe('token encryption key validation', () => {
    it('accepts a 64-character hex key', () => {
        expect(() => validateEncryptionConfig()).not.toThrow();
    });

    it('fails when TOKEN_ENCRYPTION_KEY is missing', () => {
        delete process.env.TOKEN_ENCRYPTION_KEY;
        expect(() => validateEncryptionConfig()).toThrow(/TOKEN_ENCRYPTION_KEY is not set/);
        expect(() => encryptToken('x')).toThrow(/TOKEN_ENCRYPTION_KEY is not set/);
    });

    it('fails when the key is the wrong length', () => {
        process.env.TOKEN_ENCRYPTION_KEY = 'ab'.repeat(16);
        expect(() => validateEncryptionConfig()).toThrow(/64 hex characters/);
    });

    it('fails on non-hex characters even at 64 characters', () => {
        process.env.TOKEN_ENCRYPTION_KEY = 'z' + 'a'.repeat(63);
        expect(() => validateEncryptionConfig()).toThrow(/64 hex characters/);
    });

    it('fails when the previous key is malformed or equal to the current key', () => {
        process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = 'not-hex';
        expect(() => validateEncryptionConfig()).toThrow(/TOKEN_ENCRYPTION_KEY_PREVIOUS/);
        process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = KEY_A;
        expect(() => validateEncryptionConfig()).toThrow(/must differ/);
    });
});

describe('encrypt and decrypt', () => {
    it('round-trips a token and uses the v2 format', () => {
        const encrypted = encryptToken('ya29.access-token');
        expect(encrypted.startsWith('v2:')).toBe(true);
        expect(encrypted.split(':')).toHaveLength(4);
        expect(decryptToken(encrypted)).toBe('ya29.access-token');
        expect(reEncryptIfStale(encrypted)).toBeNull();
    });

    it('rejects a token encrypted with an unknown key', () => {
        const encrypted = encryptToken('secret');
        process.env.TOKEN_ENCRYPTION_KEY = KEY_B;
        expect(() => decryptToken(encrypted)).toThrow();
    });

    it('rejects malformed ciphertext', () => {
        expect(() => decryptToken('not-a-token')).toThrow('Invalid encrypted token format');
    });
});

describe('key rotation', () => {
    it('decrypts tokens from the previous key and re-encrypts them with the current key', () => {
        const oldCiphertext = encryptToken('refresh-token');

        process.env.TOKEN_ENCRYPTION_KEY = KEY_B;
        process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = KEY_A;

        expect(decryptTokenWithStatus(oldCiphertext)).toEqual({ token: 'refresh-token', stale: true });

        const fresh = reEncryptIfStale(oldCiphertext);
        expect(fresh).not.toBeNull();

        // Once the previous key is removed, only the re-encrypted value still works.
        delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
        expect(decryptToken(fresh)).toBe('refresh-token');
        expect(() => decryptToken(oldCiphertext)).toThrow();
    });

    it('decrypts legacy iv:tag:data tokens and marks them for re-encryption', () => {
        const legacy = legacyEncrypt('legacy-token', KEY_A);
        expect(decryptTokenWithStatus(legacy)).toEqual({ token: 'legacy-token', stale: true });

        process.env.TOKEN_ENCRYPTION_KEY = KEY_B;
        process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = KEY_A;
        const fresh = reEncryptIfStale(legacy);
        expect(fresh.startsWith('v2:')).toBe(true);
        expect(decryptToken(fresh)).toBe('legacy-token');
    });
});

describe('rotateStoredTokens', () => {
    it('re-encrypts both stored tokens after a key rotation and reports the change', async () => {
        const { rotateStoredTokens } = await import('../src/config/gmail.config.js');
        const doc = {
            accessToken: encryptToken('access'),
            refreshToken: legacyEncrypt('refresh', KEY_A),
        };

        process.env.TOKEN_ENCRYPTION_KEY = KEY_B;
        process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = KEY_A;
        expect(rotateStoredTokens(doc)).toBe(true);

        delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
        expect(decryptToken(doc.accessToken)).toBe('access');
        expect(decryptToken(doc.refreshToken)).toBe('refresh');
        expect(rotateStoredTokens(doc)).toBe(false);
    });

    it('throws when neither key can decrypt a stored token', async () => {
        const { rotateStoredTokens } = await import('../src/config/gmail.config.js');
        const doc = { accessToken: encryptToken('access'), refreshToken: encryptToken('refresh') };

        process.env.TOKEN_ENCRYPTION_KEY = KEY_B;
        expect(() => rotateStoredTokens(doc)).toThrow();
    });
});
