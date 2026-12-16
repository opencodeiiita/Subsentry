import { describe, it, beforeAll as before, afterAll as after, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  getEncryptionKey,
  getPreviousEncryptionKey,
  validateEncryptionConfig,
  encryptToken,
  decryptToken,
  decryptTokenWithMeta,
  reencryptIfNeeded,
} from '../src/config/gmail.config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.resolve(__dirname, '..');

const KEY_V1 = crypto.randomBytes(32).toString('hex');
const KEY_V2 = crypto.randomBytes(32).toString('hex');
const KEY_UNRELATED = crypto.randomBytes(32).toString('hex');

const encryptLegacyUnversioned = (plaintext, hexKey) => {
  const key = Buffer.from(hexKey, 'hex');
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  let encrypted = cipher.update(plaintext, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
};

describe('Strict Token-Encryption Key Enforcement & Rotation (#402)', () => {
  const savedEnv = {};

  before(() => {
    savedEnv.TOKEN_ENCRYPTION_KEY = process.env.TOKEN_ENCRYPTION_KEY;
    savedEnv.TOKEN_ENCRYPTION_KEY_PREVIOUS = process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
    savedEnv.GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
  });

  beforeEach(() => {
    process.env.TOKEN_ENCRYPTION_KEY = KEY_V1;
    delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
    process.env.GOOGLE_CLIENT_SECRET = 'some-google-client-secret';
  });

  after(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it('rejects missing, empty, short, or long TOKEN_ENCRYPTION_KEY without falling back', () => {
    delete process.env.TOKEN_ENCRYPTION_KEY;
    assert.throws(() => getEncryptionKey(), /TOKEN_ENCRYPTION_KEY is required/);

    process.env.TOKEN_ENCRYPTION_KEY = '   ';
    assert.throws(() => getEncryptionKey(), /TOKEN_ENCRYPTION_KEY is required/);

    process.env.TOKEN_ENCRYPTION_KEY = 'abcd1234';
    assert.throws(() => getEncryptionKey(), /TOKEN_ENCRYPTION_KEY is malformed/);

    process.env.TOKEN_ENCRYPTION_KEY = `${KEY_V1}ff`;
    assert.throws(() => getEncryptionKey(), /TOKEN_ENCRYPTION_KEY is malformed/);
  });

  it('rejects 64-character non-hex TOKEN_ENCRYPTION_KEY instead of silently truncating', () => {
    process.env.TOKEN_ENCRYPTION_KEY = 'g'.repeat(64);
    assert.throws(() => getEncryptionKey(), /TOKEN_ENCRYPTION_KEY is malformed/);

    process.env.TOKEN_ENCRYPTION_KEY = `${'a'.repeat(60)}zzzz`;
    assert.throws(() => getEncryptionKey(), /TOKEN_ENCRYPTION_KEY is malformed/);
  });

  it('validates optional TOKEN_ENCRYPTION_KEY_PREVIOUS strictly when set', () => {
    assert.equal(getPreviousEncryptionKey(), null);

    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = 'z'.repeat(64);
    assert.throws(() => validateEncryptionConfig(), /TOKEN_ENCRYPTION_KEY_PREVIOUS is malformed/);

    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = KEY_V2;
    const status = validateEncryptionConfig();
    assert.equal(status.configured, true);
    assert.equal(status.hasPreviousKey, true);
    assert.equal(status.keyLength, 32);
  });

  it('performs versioned AES-256-GCM encrypt/decrypt round-trip with unique IVs', () => {
    const secretToken = 'ya29.a0AfH6SMC_test_gmail_access_token_12345';
    const enc1 = encryptToken(secretToken);
    const enc2 = encryptToken(secretToken);

    assert.notEqual(enc1, enc2);
    assert.match(enc1, /^v2:[0-9a-f]{32}:[0-9a-f]{32}:[0-9a-f]+$/);
    assert.equal(decryptToken(enc1), secretToken);
    assert.equal(decryptToken(enc2), secretToken);

    const meta = decryptTokenWithMeta(enc1);
    assert.equal(meta.plaintext, secretToken);
    assert.equal(meta.needsReencrypt, false);
    assert.equal(meta.keyUsed, 'current');
    assert.equal(meta.format, 'v2');
  });

  it('rejects tampered ciphertext or malformed encrypted token payloads', () => {
    const encrypted = encryptToken('refresh_token_secret');
    const parts = encrypted.split(':');
    const tamperedCipher = `${parts[0]}:${parts[1]}:${parts[2]}:${parts[3].slice(0, -2)}00`;

    assert.throws(() => decryptToken(tamperedCipher));
    assert.throws(() => decryptToken('not-a-valid-token'), /Invalid encrypted token format/);
    assert.throws(() => decryptToken('v9:aa:bb:cc'), /Invalid encrypted token format/);
  });

  it('decrypts v2 tokens encrypted with previous key during rotation and lazily re-encrypts to current key', () => {
    const original = '1//0g_refresh_token_before_rotation';
    process.env.TOKEN_ENCRYPTION_KEY = KEY_V1;
    const tokenEncryptedWithV1 = encryptToken(original);

    process.env.TOKEN_ENCRYPTION_KEY = KEY_V2;
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = KEY_V1;

    assert.equal(decryptToken(tokenEncryptedWithV1), original);

    const rotated = reencryptIfNeeded(tokenEncryptedWithV1);
    assert.equal(rotated.plaintext, original);
    assert.equal(rotated.rotated, true);
    assert.notEqual(rotated.encryptedToken, tokenEncryptedWithV1);
    assert.match(rotated.encryptedToken, /^v2:/);

    delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
    assert.equal(decryptToken(rotated.encryptedToken), original);
    assert.throws(() => decryptToken(tokenEncryptedWithV1));
  });

  it('decrypts legacy unversioned (iv:tag:cipher) tokens during migration and upgrades them to v2', () => {
    const original = 'ya29.legacy_unversioned_access_token';
    const legacyCiphertext = encryptLegacyUnversioned(original, KEY_V1);
    assert.equal(legacyCiphertext.split(':').length, 3);

    process.env.TOKEN_ENCRYPTION_KEY = KEY_V2;
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = KEY_V1;

    const meta = decryptTokenWithMeta(legacyCiphertext);
    assert.equal(meta.plaintext, original);
    assert.equal(meta.format, 'legacy');
    assert.equal(meta.keyUsed, 'previous');
    assert.equal(meta.needsReencrypt, true);

    const upgraded = reencryptIfNeeded(legacyCiphertext);
    assert.equal(upgraded.rotated, true);
    assert.match(upgraded.encryptedToken, /^v2:/);

    delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
    assert.equal(decryptToken(upgraded.encryptedToken), original);
  });

  it('fails decryption when neither current nor previous key matches the ciphertext', () => {
    process.env.TOKEN_ENCRYPTION_KEY = KEY_V1;
    const encrypted = encryptToken('secret');

    process.env.TOKEN_ENCRYPTION_KEY = KEY_V2;
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = KEY_UNRELATED;

    assert.throws(() => decryptToken(encrypted), /Failed to decrypt token/);
  });

  it('refuses to start server.js when TOKEN_ENCRYPTION_KEY is missing, non-hex, or wrong length', () => {
    const invalidConfigs = [
      { label: 'missing', value: undefined },
      { label: 'short', value: 'deadbeef' },
      { label: 'non-hex 64 chars', value: 'z'.repeat(64) },
    ];

    for (const cfg of invalidConfigs) {
      const env = {
        ...process.env,
        NODE_ENV: 'production',
        MONGO_URI: 'mongodb://127.0.0.1:27017/subsentry_test',
      };
      delete env.SKIP_STARTUP_KEY_VALIDATION;
      if (cfg.value === undefined) {
        delete env.TOKEN_ENCRYPTION_KEY;
      } else {
        env.TOKEN_ENCRYPTION_KEY = cfg.value;
      }

      const result = spawnSync(process.execPath, ['src/server.js'], {
        cwd: SERVER_ROOT,
        env,
        encoding: 'utf8',
        timeout: 5000,
      });

      assert.notEqual(result.status, 0, `Server should refuse to start when key is ${cfg.label}`);
      assert.match(result.stderr, /TOKEN_ENCRYPTION_KEY/);
    }
  });

  it('contains no hardcoded default encryption key fallback in gmail.config.js', () => {
    const configSource = fs.readFileSync(path.join(SERVER_ROOT, 'src/config/gmail.config.js'), 'utf8');
    assert.equal(configSource.includes('default-key'), false);
  });
});
