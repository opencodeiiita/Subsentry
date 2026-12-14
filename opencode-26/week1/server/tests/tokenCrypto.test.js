import crypto from 'crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  decryptToken,
  encryptToken,
  getEncryptionKey,
  reencryptToken,
  validateEncryptionConfig,
} from '../src/config/gmail.config.js';

const ORIGINAL_KEY = process.env.TOKEN_ENCRYPTION_KEY;
const ORIGINAL_PREV = process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
const ORIGINAL_SECRET = process.env.GOOGLE_CLIENT_SECRET;

const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);

function makeLegacyCiphertext(plaintext, hexKey) {
  const key = Buffer.from(hexKey, 'hex');
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  let encrypted = cipher.update(plaintext, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted}`;
}

afterEach(() => {
  process.env.TOKEN_ENCRYPTION_KEY = ORIGINAL_KEY;
  process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = ORIGINAL_PREV;
  process.env.GOOGLE_CLIENT_SECRET = ORIGINAL_SECRET;
});

describe('Token encryption key enforcement & rotation', () => {
  it('throws when TOKEN_ENCRYPTION_KEY is missing even if GOOGLE_CLIENT_SECRET is set', () => {
    delete process.env.TOKEN_ENCRYPTION_KEY;
    process.env.GOOGLE_CLIENT_SECRET = 'some-client-secret';
    expect(() => getEncryptionKey()).toThrow(/TOKEN_ENCRYPTION_KEY/);
    expect(() => validateEncryptionConfig()).toThrow(/TOKEN_ENCRYPTION_KEY/);
  });

  it('rejects short, long, and non-hex 64-char keys', () => {
    process.env.TOKEN_ENCRYPTION_KEY = 'abcd';
    expect(() => getEncryptionKey()).toThrow(/64 valid hexadecimal/);

    process.env.TOKEN_ENCRYPTION_KEY = 'a'.repeat(66);
    expect(() => getEncryptionKey()).toThrow(/64 valid hexadecimal/);

    process.env.TOKEN_ENCRYPTION_KEY = 'z'.repeat(64);
    expect(() => getEncryptionKey()).toThrow(/64 valid hexadecimal/);
  });

  it('encrypts with v2 prefix and decrypts round-trip', () => {
    process.env.TOKEN_ENCRYPTION_KEY = KEY_A;
    delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;

    const cipher = encryptToken('ya29.secret-oauth-token');
    expect(cipher.startsWith('v2:')).toBe(true);
    expect(cipher.split(':').length).toBe(4);
    expect(decryptToken(cipher)).toBe('ya29.secret-oauth-token');
  });

  it('decrypts v2 and legacy 3-part tokens encrypted with TOKEN_ENCRYPTION_KEY_PREVIOUS and re-encrypts under new key', () => {
    process.env.TOKEN_ENCRYPTION_KEY = KEY_A;
    const oldV2 = encryptToken('refresh-token-v2');
    const oldLegacy = makeLegacyCiphertext('refresh-token-legacy', KEY_A);

    process.env.TOKEN_ENCRYPTION_KEY = KEY_B;
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = KEY_A;

    expect(decryptToken(oldV2)).toBe('refresh-token-v2');
    expect(decryptToken(oldLegacy)).toBe('refresh-token-legacy');

    const rotated = reencryptToken(oldLegacy);
    expect(rotated.startsWith('v2:')).toBe(true);
    delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
    expect(decryptToken(rotated)).toBe('refresh-token-legacy');
  });
});
