import crypto from 'crypto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  encryptToken,
  decryptToken,
  decryptTokenWithMeta,
  reEncryptStoredTokens,
  validateEncryptionConfig,
} from '../src/config/gmail.config.js';

const KEY_A = 'a'.repeat(64);
const KEY_B = '0123456789abcdef'.repeat(4);

const ENV_KEYS = ['TOKEN_ENCRYPTION_KEY', 'TOKEN_ENCRYPTION_KEY_PREVIOUS', 'GOOGLE_CLIENT_SECRET'];
let savedEnv;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** Encrypt the way the pre-v2 code did: iv:authTag:cipher, no version prefix. */
const legacyEncrypt = (plain, hexKey) => {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(hexKey, 'hex'), iv);
  let enc = cipher.update(plain, 'utf8', 'hex');
  enc += cipher.final('hex');
  return `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${enc}`;
};

describe('TOKEN_ENCRYPTION_KEY validation', () => {
  it('refuses to start when the key is missing', () => {
    expect(() => validateEncryptionConfig()).toThrow(/TOKEN_ENCRYPTION_KEY is not set/);
  });

  it('does not fall back to GOOGLE_CLIENT_SECRET or a default key', () => {
    process.env.GOOGLE_CLIENT_SECRET = 'some-client-secret';
    expect(() => encryptToken('secret')).toThrow(/TOKEN_ENCRYPTION_KEY is not set/);
  });

  it('rejects a key that is too short', () => {
    process.env.TOKEN_ENCRYPTION_KEY = 'ab'.repeat(16); // 16 bytes
    expect(() => validateEncryptionConfig()).toThrow(/64 hexadecimal characters/);
  });

  it('rejects 64 characters that are not all hex instead of truncating', () => {
    process.env.TOKEN_ENCRYPTION_KEY = `${'a'.repeat(62)}zz`;
    expect(() => validateEncryptionConfig()).toThrow(/64 hexadecimal characters/);
  });

  it('rejects a malformed previous key', () => {
    process.env.TOKEN_ENCRYPTION_KEY = KEY_A;
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = 'not-hex';
    expect(() => validateEncryptionConfig()).toThrow(/TOKEN_ENCRYPTION_KEY_PREVIOUS must be exactly/);
  });

  it('rejects a previous key identical to the current key', () => {
    process.env.TOKEN_ENCRYPTION_KEY = KEY_A;
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = KEY_A;
    expect(() => validateEncryptionConfig()).toThrow(/must differ/);
  });

  it('accepts a valid key with or without a previous key', () => {
    process.env.TOKEN_ENCRYPTION_KEY = KEY_A;
    expect(() => validateEncryptionConfig()).not.toThrow();
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = KEY_B;
    expect(() => validateEncryptionConfig()).not.toThrow();
  });
});

describe('encrypt / decrypt', () => {
  beforeEach(() => {
    process.env.TOKEN_ENCRYPTION_KEY = KEY_A;
  });

  it('round-trips a token and writes the v2 format', () => {
    const stored = encryptToken('ya29.access-token');
    expect(stored.startsWith('v2:')).toBe(true);
    expect(stored.split(':')).toHaveLength(4);
    expect(decryptToken(stored)).toBe('ya29.access-token');
  });

  it('uses a fresh IV every time', () => {
    expect(encryptToken('same')).not.toBe(encryptToken('same'));
  });

  it('still decrypts legacy unversioned tokens and flags them for re-encryption', () => {
    const legacy = legacyEncrypt('legacy-token', KEY_A);
    const result = decryptTokenWithMeta(legacy);
    expect(result).toEqual({ value: 'legacy-token', needsReEncryption: true });
  });

  it('rejects tampered ciphertext', () => {
    const stored = encryptToken('token');
    const tampered = stored.slice(0, -2) + (stored.endsWith('00') ? '11' : '00');
    expect(() => decryptToken(tampered)).toThrow();
  });

  it('rejects malformed stored values', () => {
    expect(() => decryptToken('garbage')).toThrow(/Invalid encrypted token format/);
    expect(() => decryptToken('v3:a:b:c')).toThrow(/Invalid encrypted token format/);
  });
});

describe('key rotation', () => {
  it('decrypts tokens written with the previous key after rotation', () => {
    process.env.TOKEN_ENCRYPTION_KEY = KEY_A;
    const storedWithOldKey = encryptToken('refresh-token');

    process.env.TOKEN_ENCRYPTION_KEY = KEY_B;
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = KEY_A;

    expect(decryptTokenWithMeta(storedWithOldKey)).toEqual({
      value: 'refresh-token',
      needsReEncryption: true,
    });
  });

  it('decrypts legacy tokens written with the previous key', () => {
    const legacyOld = legacyEncrypt('old-legacy', KEY_A);
    process.env.TOKEN_ENCRYPTION_KEY = KEY_B;
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = KEY_A;

    expect(decryptToken(legacyOld)).toBe('old-legacy');
  });

  it('fails once the previous key is removed', () => {
    process.env.TOKEN_ENCRYPTION_KEY = KEY_A;
    const storedWithOldKey = encryptToken('refresh-token');

    process.env.TOKEN_ENCRYPTION_KEY = KEY_B;
    expect(() => decryptToken(storedWithOldKey)).toThrow();
  });

  it('lazily re-encrypts stored tokens onto the current key', () => {
    process.env.TOKEN_ENCRYPTION_KEY = KEY_A;
    const doc = {
      accessToken: encryptToken('access'),
      refreshToken: legacyEncrypt('refresh', KEY_A),
    };

    process.env.TOKEN_ENCRYPTION_KEY = KEY_B;
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = KEY_A;

    expect(reEncryptStoredTokens(doc)).toBe(true);

    // After migration the old key is no longer needed.
    delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
    expect(decryptTokenWithMeta(doc.accessToken)).toEqual({ value: 'access', needsReEncryption: false });
    expect(decryptTokenWithMeta(doc.refreshToken)).toEqual({ value: 'refresh', needsReEncryption: false });
  });

  it('leaves tokens already on the current key untouched', () => {
    process.env.TOKEN_ENCRYPTION_KEY = KEY_A;
    const doc = { accessToken: encryptToken('access'), refreshToken: encryptToken('refresh') };
    const before = { ...doc };

    expect(reEncryptStoredTokens(doc)).toBe(false);
    expect(doc).toEqual(before);
  });
});
