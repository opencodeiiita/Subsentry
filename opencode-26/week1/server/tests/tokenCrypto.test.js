import crypto from 'crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  decryptToken,
  decryptTokenWithRotation,
  encryptToken,
  getEncryptionKey,
  validateEncryptionConfig,
} from '../src/config/gmail.config.js';

const KEY_1 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const KEY_2 = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

const origKey = process.env.TOKEN_ENCRYPTION_KEY;
const origPrev = process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;

afterEach(() => {
  if (origKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
  else process.env.TOKEN_ENCRYPTION_KEY = origKey;

  if (origPrev === undefined) delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
  else process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = origPrev;
});

describe('Token encryption key enforcement and rotation', () => {
  it('throws when TOKEN_ENCRYPTION_KEY is missing, short, or non-hex', () => {
    delete process.env.TOKEN_ENCRYPTION_KEY;
    expect(() => getEncryptionKey()).toThrow(/TOKEN_ENCRYPTION_KEY/);
    expect(() => validateEncryptionConfig()).toThrow(/TOKEN_ENCRYPTION_KEY/);

    process.env.TOKEN_ENCRYPTION_KEY = 'abcd';
    expect(() => getEncryptionKey()).toThrow(/64-character hexadecimal/);

    process.env.TOKEN_ENCRYPTION_KEY = 'z'.repeat(64);
    expect(() => getEncryptionKey()).toThrow(/64-character hexadecimal/);
  });

  it('encrypts with v2 prefix and decrypts round-trip', () => {
    process.env.TOKEN_ENCRYPTION_KEY = KEY_1;
    const cipher = encryptToken('refresh-secret-token');
    expect(cipher.startsWith('v2:')).toBe(true);
    expect(decryptToken(cipher)).toBe('refresh-secret-token');
  });

  it('decrypts legacy 3-part tokens and rotates from TOKEN_ENCRYPTION_KEY_PREVIOUS', () => {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(KEY_1, 'hex'), iv);
    let enc = cipher.update('legacy-token-1', 'utf8', 'hex');
    enc += cipher.final('hex');
    const legacyCipher = `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${enc}`;

    process.env.TOKEN_ENCRYPTION_KEY = KEY_2;
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = KEY_1;

    const result = decryptTokenWithRotation(legacyCipher);
    expect(result.plaintext).toBe('legacy-token-1');
    expect(result.reencrypted).toBeTruthy();
    expect(result.reencrypted.startsWith('v2:')).toBe(true);
    expect(decryptToken(result.reencrypted)).toBe('legacy-token-1');
  });
});
