
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import crypto from 'crypto';

import {
    encryptToken,
    decryptToken,
    decryptTokenWithMetadata,
    validateEncryptionKey,
} from '../src/config/gmail.config.js';

const VALID_KEY = crypto.randomBytes(32).toString('hex');
const PREVIOUS_KEY = crypto.randomBytes(32).toString('hex');

const createLegacyToken = (token, keyHex) => {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv(
        'aes-256-gcm',
        Buffer.from(keyHex, 'hex'),
        iv
    );

    let encrypted = cipher.update(token, 'utf8', 'hex');
    encrypted += cipher.final('hex');

    const authTag = cipher.getAuthTag();

    return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
};

describe('Token encryption', () => {
    beforeEach(() => {
        process.env.TOKEN_ENCRYPTION_KEY = VALID_KEY;
        delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
    });

    afterEach(() => {
        delete process.env.TOKEN_ENCRYPTION_KEY;
        delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
    });

    it('encrypts and decrypts a token successfully', () => {
        const token = 'sample-access-token';

        const encrypted = encryptToken(token);

        expect(encrypted.startsWith('v2:')).toBe(true);
        expect(decryptToken(encrypted)).toBe(token);
    });

    it('rejects a missing encryption key', () => {
        delete process.env.TOKEN_ENCRYPTION_KEY;

        expect(() => validateEncryptionKey()).toThrow(
            /TOKEN_ENCRYPTION_KEY/
        );
    });

    it('rejects a key that is not 64 hexadecimal characters', () => {
        process.env.TOKEN_ENCRYPTION_KEY = 'invalid-key';

        expect(() => validateEncryptionKey()).toThrow(
            /64 hexadecimal characters/
        );
    });

    it('rejects a 64-character non-hexadecimal key', () => {
        process.env.TOKEN_ENCRYPTION_KEY = 'z'.repeat(64);

        expect(() => encryptToken('sample-token')).toThrow(
            /64 hexadecimal characters/
        );
    });

    it('decrypts tokens encrypted with the previous key', () => {
        const token = 'old-refresh-token';

        process.env.TOKEN_ENCRYPTION_KEY = VALID_KEY;
        process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = PREVIOUS_KEY;

        const oldEncrypted = createLegacyToken(token, PREVIOUS_KEY);
        const result = decryptTokenWithMetadata(oldEncrypted);

        expect(result.token).toBe(token);
        expect(result.needsReEncryption).toBe(true);
    });

    it('decrypts legacy unversioned tokens with the current key', () => {
        const token = 'legacy-token';
        const encrypted = createLegacyToken(token, VALID_KEY);

        const result = decryptTokenWithMetadata(encrypted);

        expect(result.token).toBe(token);
        expect(result.needsReEncryption).toBe(true);
    });

    it('rejects malformed encrypted tokens', () => {
        expect(() => decryptToken('invalid-format')).toThrow(
            'Invalid encrypted token format'
        );
    });

    it('rejects a malformed previous encryption key', () => {
        process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = 'not-a-valid-key';

        expect(() => validateEncryptionKey()).toThrow(
            /TOKEN_ENCRYPTION_KEY_PREVIOUS/
        );
    });
});
