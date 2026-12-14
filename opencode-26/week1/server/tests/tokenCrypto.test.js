import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  decryptToken,
  decryptTokenWithMetadata,
  encryptToken,
  getEncryptionKeys,
  reEncryptStoredTokens,
  validateEncryptionConfig,
} from '../src/config/gmail.config.js';

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY_A = crypto.randomBytes(32).toString('hex');
const KEY_B = crypto.randomBytes(32).toString('hex');
const ENV_NAMES = ['TOKEN_ENCRYPTION_KEY', 'TOKEN_ENCRYPTION_KEY_PREVIOUS', 'GOOGLE_CLIENT_SECRET'];

const savedEnv = {};

const setKeys = (current, previous) => {
  process.env.TOKEN_ENCRYPTION_KEY = current;
  if (previous === undefined) delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
  else process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = previous;
};

// The old on-disk format: iv:authTag:ciphertext, no version prefix
const legacyEncrypt = (plaintext, keyHex) => {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), iv);
  const data = cipher.update(plaintext, 'utf8', 'hex') + cipher.final('hex');
  return `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${data}`;
};

beforeEach(() => {
  for (const name of ENV_NAMES) savedEnv[name] = process.env[name];
  delete process.env.GOOGLE_CLIENT_SECRET;
  setKeys(KEY_A);
});

afterEach(() => {
  for (const name of ENV_NAMES) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
});

describe('encrypt / decrypt round-trip', () => {
  it('decrypts what it encrypts', () => {
    const token = 'ya29.a0AfH6SMB-example-access-token';
    expect(decryptToken(encryptToken(token))).toBe(token);
  });

  it('handles unicode and empty strings', () => {
    for (const token of ['', 'tökén-✓-🔐']) {
      expect(decryptToken(encryptToken(token))).toBe(token);
    }
  });

  it('writes the versioned v2:<iv>:<tag>:<cipher> format', () => {
    const parts = encryptToken('refresh-token').split(':');
    expect(parts).toHaveLength(4);
    expect(parts[0]).toBe('v2');
    expect(parts[1]).toMatch(/^[0-9a-f]{32}$/);
    expect(parts[2]).toMatch(/^[0-9a-f]{32}$/);
  });

  it('uses a fresh random IV every time', () => {
    expect(encryptToken('same')).not.toBe(encryptToken('same'));
  });

  it('rejects a tampered ciphertext', () => {
    const [version, iv, tag, data] = encryptToken('secret').split(':');
    const flipped = (parseInt(data[0], 16) ^ 1).toString(16) + data.slice(1);
    expect(() => decryptToken([version, iv, tag, flipped].join(':'))).toThrow(/Unsupported state/);
  });

  it.each([
    ['too few parts', 'abc:def'],
    ['unknown version', `v9:${'0'.repeat(32)}:${'0'.repeat(32)}:abcd`],
    ['non-hex iv', `v2:${'z'.repeat(32)}:${'0'.repeat(32)}:abcd`],
    ['short auth tag', `v2:${'0'.repeat(32)}:${'0'.repeat(8)}:abcd`],
    ['not a string', null],
  ])('rejects a malformed stored token: %s', (_label, value) => {
    expect(() => decryptToken(value)).toThrow(/Invalid encrypted token format/);
  });
});

describe('TOKEN_ENCRYPTION_KEY validation (no fallback)', () => {
  it('accepts a 64-character hex key', () => {
    expect(() => validateEncryptionConfig()).not.toThrow();
    expect(getEncryptionKeys().current).toHaveLength(32);
  });

  it('throws when the key is missing, even if GOOGLE_CLIENT_SECRET is set', () => {
    delete process.env.TOKEN_ENCRYPTION_KEY;
    process.env.GOOGLE_CLIENT_SECRET = 'some-client-secret';
    expect(() => validateEncryptionConfig()).toThrow(/TOKEN_ENCRYPTION_KEY is not set/);
    expect(() => encryptToken('token')).toThrow(/TOKEN_ENCRYPTION_KEY is not set/);
  });

  it('throws when the key is an empty string', () => {
    setKeys('   ');
    expect(() => validateEncryptionConfig()).toThrow(/TOKEN_ENCRYPTION_KEY is not set/);
  });

  it.each([
    ['64 chars but non-hex', 'g'.repeat(64)],
    ['valid hex prefix then junk (Buffer.from would silently truncate)', `${'a'.repeat(62)}zz`],
    ['63 chars', 'a'.repeat(63)],
    ['66 chars', 'a'.repeat(66)],
    ['16-byte key', crypto.randomBytes(16).toString('hex')],
    ['base64 instead of hex', crypto.randomBytes(32).toString('base64')],
  ])('throws for a malformed key: %s', (_label, key) => {
    setKeys(key);
    expect(() => validateEncryptionConfig()).toThrow(/exactly 64 hexadecimal characters/);
    expect(() => encryptToken('token')).toThrow(/exactly 64 hexadecimal characters/);
  });

  it('throws for a malformed TOKEN_ENCRYPTION_KEY_PREVIOUS', () => {
    setKeys(KEY_A, 'not-a-key');
    expect(() => validateEncryptionConfig()).toThrow(/TOKEN_ENCRYPTION_KEY_PREVIOUS must be exactly 64/);
  });

  it('has no hardcoded default key anywhere in the server source', () => {
    const files = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (full.endsWith('.js')) files.push(full);
      }
    };
    walk(path.join(SERVER_DIR, 'src'));

    for (const file of files) {
      const source = fs.readFileSync(file, 'utf8');
      expect(source, file).not.toMatch(/default-key/);
      expect(source, file).not.toMatch(/createHash\([^)]*\)[\s\S]{0,80}GOOGLE_CLIENT_SECRET/);
    }
  });
});

describe('key rotation', () => {
  it('decrypts a token written with the previous key and flags it for re-encryption', () => {
    setKeys(KEY_A);
    const oldToken = encryptToken('refresh-token');

    setKeys(KEY_B, KEY_A);
    expect(decryptTokenWithMetadata(oldToken)).toEqual({
      plaintext: 'refresh-token',
      needsReEncryption: true,
    });
  });

  it('does not flag tokens that already use the current key', () => {
    setKeys(KEY_B, KEY_A);
    expect(decryptTokenWithMetadata(encryptToken('fresh')).needsReEncryption).toBe(false);
  });

  it('fails once the previous key is removed', () => {
    setKeys(KEY_A);
    const oldToken = encryptToken('refresh-token');

    setKeys(KEY_B);
    expect(() => decryptToken(oldToken)).toThrow(/Unsupported state/);
  });

  it('decrypts legacy iv:tag:cipher tokens with the current key and flags them', () => {
    const legacy = legacyEncrypt('legacy-token', KEY_A);
    expect(decryptTokenWithMetadata(legacy)).toEqual({
      plaintext: 'legacy-token',
      needsReEncryption: true,
    });
  });

  it('decrypts legacy tokens with the previous key during a migration', () => {
    const legacy = legacyEncrypt('legacy-token', KEY_A);
    setKeys(KEY_B, KEY_A);
    expect(decryptToken(legacy)).toBe('legacy-token');
  });

  it('reEncryptStoredTokens migrates a GmailToken document to the current key', () => {
    setKeys(KEY_A);
    const doc = {
      accessToken: encryptToken('access-token'),
      refreshToken: legacyEncrypt('refresh-token', KEY_A),
    };

    setKeys(KEY_B, KEY_A);
    expect(reEncryptStoredTokens(doc)).toBe(true);
    expect(doc.accessToken.startsWith('v2:')).toBe(true);
    expect(doc.refreshToken.startsWith('v2:')).toBe(true);

    // After migration the old key can be dropped
    setKeys(KEY_B);
    expect(decryptToken(doc.accessToken)).toBe('access-token');
    expect(decryptToken(doc.refreshToken)).toBe('refresh-token');
    expect(reEncryptStoredTokens(doc)).toBe(false);
  });
});

describe('server startup', () => {
  // Runs the real entry point from an empty folder, so no local .env is picked up
  const startServer = (key) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'subsentry-startup-'));
    const env = {
      ...process.env,
      MONGO_URI: 'mongodb://127.0.0.1:1/subsentry-startup-test',
      TOKEN_ENCRYPTION_KEY: key,
    };
    delete env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
    const result = spawnSync(process.execPath, [path.join(SERVER_DIR, 'src/server.js')], {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 15000,
    });
    fs.rmSync(cwd, { recursive: true, force: true });
    return result;
  };

  it.each([
    ['missing', '', /TOKEN_ENCRYPTION_KEY is not set/],
    ['non-hex', 'x'.repeat(64), /exactly 64 hexadecimal characters/],
    ['wrong length', 'ab'.repeat(16), /exactly 64 hexadecimal characters/],
  ])('refuses to start when the key is %s', (_label, key, message) => {
    const result = startServer(key);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(message);
    expect(result.stdout).not.toMatch(/running on port/);
  });
});
