import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  decryptToken,
  decryptTokenWithRotation,
  encryptToken,
  getEncryptionKey,
  validateTokenEncryptionConfig,
} from '../src/config/gmail.config.js';

const KEY_A = crypto.randomBytes(32).toString('hex');
const KEY_B = crypto.randomBytes(32).toString('hex');

const savedEnv = {};

beforeEach(() => {
  savedEnv.TOKEN_ENCRYPTION_KEY = process.env.TOKEN_ENCRYPTION_KEY;
  savedEnv.TOKEN_ENCRYPTION_KEY_PREVIOUS = process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
  savedEnv.GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
  delete process.env.TOKEN_ENCRYPTION_KEY;
  delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
});

afterEach(() => {
  if (savedEnv.TOKEN_ENCRYPTION_KEY === undefined) {
    delete process.env.TOKEN_ENCRYPTION_KEY;
  } else {
    process.env.TOKEN_ENCRYPTION_KEY = savedEnv.TOKEN_ENCRYPTION_KEY;
  }
  if (savedEnv.TOKEN_ENCRYPTION_KEY_PREVIOUS === undefined) {
    delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
  } else {
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = savedEnv.TOKEN_ENCRYPTION_KEY_PREVIOUS;
  }
  if (savedEnv.GOOGLE_CLIENT_SECRET === undefined) {
    delete process.env.GOOGLE_CLIENT_SECRET;
  } else {
    process.env.GOOGLE_CLIENT_SECRET = savedEnv.GOOGLE_CLIENT_SECRET;
  }
});

describe('Strict Token Encryption Key Enforcement & Rotation', () => {
  it('throws when TOKEN_ENCRYPTION_KEY is missing (even if GOOGLE_CLIENT_SECRET is set)', () => {
    process.env.GOOGLE_CLIENT_SECRET = 'some-google-secret';
    assert.throws(() => getEncryptionKey(), /TOKEN_ENCRYPTION_KEY is required/);
    assert.throws(() => validateTokenEncryptionConfig(), /TOKEN_ENCRYPTION_KEY is required/);
  });

  it('throws when TOKEN_ENCRYPTION_KEY is wrong length', () => {
    process.env.TOKEN_ENCRYPTION_KEY = 'deadbeef';
    assert.throws(() => getEncryptionKey(), /64 valid hexadecimal characters/);
  });

  it('throws when TOKEN_ENCRYPTION_KEY has 64 chars but contains non-hex characters', () => {
    process.env.TOKEN_ENCRYPTION_KEY = 'z'.repeat(64);
    assert.throws(() => getEncryptionKey(), /64 valid hexadecimal characters/);
  });

  it('throws when TOKEN_ENCRYPTION_KEY_PREVIOUS is set but malformed', () => {
    process.env.TOKEN_ENCRYPTION_KEY = KEY_A;
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = 'not-valid-hex';
    assert.throws(() => validateTokenEncryptionConfig(), /TOKEN_ENCRYPTION_KEY_PREVIOUS/);
  });

  it('encrypts with v2 prefix and decrypts round-trip with valid 32-byte hex key', () => {
    process.env.TOKEN_ENCRYPTION_KEY = KEY_A;
    const secret = 'ya29.test-gmail-oauth-token-12345';
    const ciphertext = encryptToken(secret);

    assert.ok(ciphertext.startsWith('v2:'), 'expected v2: version prefix');
    assert.equal(decryptToken(ciphertext), secret);

    const res = decryptTokenWithRotation(ciphertext);
    assert.equal(res.plaintext, secret);
    assert.equal(res.rotated, false);
    assert.equal(res.reencrypted, null);
  });

  it('decrypts legacy unversioned (iv:tag:cipher) tokens and marks them for rotation', () => {
    process.env.TOKEN_ENCRYPTION_KEY = KEY_A;
    const secret = 'legacy-refresh-token-xyz';
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(KEY_A, 'hex'), iv);
    let enc = cipher.update(secret, 'utf8', 'hex');
    enc += cipher.final('hex');
    const tag = cipher.getAuthTag();
    const legacyCiphertext = `${iv.toString('hex')}:${tag.toString('hex')}:${enc}`;

    assert.equal(decryptToken(legacyCiphertext), secret);
    const res = decryptTokenWithRotation(legacyCiphertext);
    assert.equal(res.plaintext, secret);
    assert.equal(res.rotated, true);
    assert.ok(res.reencrypted?.startsWith('v2:'));
    assert.equal(decryptToken(res.reencrypted), secret);
  });

  it('rotates tokens encrypted with TOKEN_ENCRYPTION_KEY_PREVIOUS to current TOKEN_ENCRYPTION_KEY', () => {
    process.env.TOKEN_ENCRYPTION_KEY = KEY_A;
    const secret = 'refresh-token-before-rotation';
    const oldCiphertext = encryptToken(secret);

    // Rotate to KEY_B with KEY_A as previous
    process.env.TOKEN_ENCRYPTION_KEY = KEY_B;
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = KEY_A;

    assert.equal(decryptToken(oldCiphertext), secret);

    const rotated = decryptTokenWithRotation(oldCiphertext);
    assert.equal(rotated.plaintext, secret);
    assert.equal(rotated.rotated, true);
    assert.ok(rotated.reencrypted?.startsWith('v2:'));

    // Retire KEY_A and confirm re-encrypted ciphertext decrypts with KEY_B alone
    delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
    assert.equal(decryptToken(rotated.reencrypted), secret);
    assert.throws(() => decryptToken(oldCiphertext));
  });

  it('rejects tampered ciphertext', () => {
    process.env.TOKEN_ENCRYPTION_KEY = KEY_A;
    const ciphertext = encryptToken('sensitive-token');
    const parts = ciphertext.split(':');
    parts[3] = '00'.repeat(Math.max(1, parts[3].length / 2));
    assert.throws(() => decryptToken(parts.join(':')));
  });
});
