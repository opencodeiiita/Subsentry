import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { connectDBMock } = vi.hoisted(() => ({ connectDBMock: vi.fn() }));
vi.mock('../src/config/db.js', () => ({ connectDB: connectDBMock }));

import {
  decryptToken,
  decryptTokenWithInfo,
  encryptToken,
  getEncryptionKey,
  rotateStoredTokensIfNeeded,
} from '../src/config/gmail.config.js';
import { startServer, validateStartupConfig } from '../src/server.js';
import { getStatus } from '../src/controllers/gmail.controller.js';
import { GmailToken } from '../src/models/GmailToken.js';

const KEY_V1 = '11'.repeat(32);
const KEY_V2 = '22'.repeat(32);

function encryptLegacyUnprefixed(plaintext, hexKey) {
  const key = Buffer.from(hexKey, 'hex');
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  let encrypted = cipher.update(plaintext, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const tag = cipher.getAuthTag().toString('hex');
  return `${iv.toString('hex')}:${tag}:${encrypted}`;
}

describe('TOKEN_ENCRYPTION_KEY enforcement and key rotation (#402)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.TOKEN_ENCRYPTION_KEY = KEY_V2;
    delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
    delete process.env.GOOGLE_CLIENT_SECRET;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it('rejects missing TOKEN_ENCRYPTION_KEY even when GOOGLE_CLIENT_SECRET is present (no default-key fallback)', async () => {
    delete process.env.TOKEN_ENCRYPTION_KEY;
    process.env.GOOGLE_CLIENT_SECRET = 'super-secret-oauth-client';

    expect(() => getEncryptionKey()).toThrow(/TOKEN_ENCRYPTION_KEY is required/);
    expect(() => validateStartupConfig()).toThrow(/TOKEN_ENCRYPTION_KEY is required/);
    await expect(startServer()).rejects.toThrow(/TOKEN_ENCRYPTION_KEY is required/);
    expect(connectDBMock).not.toHaveBeenCalled();
    expect(() => encryptToken('secret-oauth-token')).toThrow(/TOKEN_ENCRYPTION_KEY is required/);
  });

  it('rejects wrong-length and 64-character non-hex TOKEN_ENCRYPTION_KEY strings cleanly', () => {
    const invalidKeys = [
      'too-short',
      'ab'.repeat(31), // 62 hex chars (31 bytes)
      'ab'.repeat(33), // 66 hex chars (33 bytes)
      `${'00'.repeat(31)}zz`, // 64 chars but ends in non-hex 'zz'
      `zz${'00'.repeat(31)}`, // 64 chars starting with non-hex 'zz'
      `${'00'.repeat(31)}  `, // whitespace padding
    ];

    for (const candidate of invalidKeys) {
      process.env.TOKEN_ENCRYPTION_KEY = candidate;
      expect(() => getEncryptionKey()).toThrow(/TOKEN_ENCRYPTION_KEY is invalid/);
      expect(() => validateStartupConfig()).toThrow(/TOKEN_ENCRYPTION_KEY is invalid/);
    }
  });

  it('rejects invalid TOKEN_ENCRYPTION_KEY_PREVIOUS during startup validation', () => {
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = `${'aa'.repeat(31)}gg`;
    expect(() => validateStartupConfig()).toThrow(/TOKEN_ENCRYPTION_KEY_PREVIOUS is invalid/);
  });

  it('encrypts with v2 version prefix and detects ciphertext tampering', () => {
    const token = 'ya29.a0AfH6SM_test_access_token';
    const ciphertext = encryptToken(token);

    expect(ciphertext.startsWith('v2:')).toBe(true);
    expect(ciphertext.split(':')).toHaveLength(4);

    const decoded = decryptTokenWithInfo(ciphertext);
    expect(decoded).toEqual({ plaintext: token, needsReencryption: false });
    expect(decryptToken(ciphertext)).toBe(token);

    // Flip last hex character in auth tag or ciphertext -> must fail GCM authentication
    const parts = ciphertext.split(':');
    parts[2] = (parts[2].startsWith('a') ? 'b' : 'a') + parts[2].slice(1);
    expect(() => decryptToken(parts.join(':'))).toThrow(/Invalid encrypted token/);
  });

  it('decrypts legacy unprefixed (iv:tag:cipher) and v2 tokens encrypted under TOKEN_ENCRYPTION_KEY_PREVIOUS', () => {
    // Legacy token written before key rotation under KEY_V1
    const legacyCipher = encryptLegacyUnprefixed('refresh_token_legacy_v1', KEY_V1);

    // Versioned v2 token written under KEY_V1 before rotating to KEY_V2
    process.env.TOKEN_ENCRYPTION_KEY = KEY_V1;
    const prevV2Cipher = encryptToken('access_token_prev_v2');

    // Rotate active key to KEY_V2 while keeping KEY_V1 in TOKEN_ENCRYPTION_KEY_PREVIOUS
    process.env.TOKEN_ENCRYPTION_KEY = KEY_V2;
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = KEY_V1;

    const legacyInfo = decryptTokenWithInfo(legacyCipher);
    expect(legacyInfo).toEqual({ plaintext: 'refresh_token_legacy_v1', needsReencryption: true });

    const prevV2Info = decryptTokenWithInfo(prevV2Cipher);
    expect(prevV2Info).toEqual({ plaintext: 'access_token_prev_v2', needsReencryption: true });
  });

  it('lazily re-encrypts rotated GmailToken records on use so they survive removing TOKEN_ENCRYPTION_KEY_PREVIOUS', async () => {
    const legacyAccess = encryptLegacyUnprefixed('access_old_123', KEY_V1);
    const legacyRefresh = encryptLegacyUnprefixed('refresh_old_456', KEY_V1);

    process.env.TOKEN_ENCRYPTION_KEY = KEY_V2;
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = KEY_V1;

    const saveMock = vi.fn().mockResolvedValue(true);
    const doc = {
      userId: 'user_rotation_test',
      email: 'user@example.com',
      accessToken: legacyAccess,
      refreshToken: legacyRefresh,
      expiresAt: new Date(Date.now() + 3600_000),
      connectedAt: new Date(),
      save: saveMock,
    };

    const result = await rotateStoredTokensIfNeeded(doc);
    expect(result).toEqual({
      accessToken: 'access_old_123',
      refreshToken: 'refresh_old_456',
      rotated: true,
    });
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(doc.accessToken.startsWith('v2:')).toBe(true);
    expect(doc.refreshToken.startsWith('v2:')).toBe(true);

    // Retire old key completely -> re-encrypted tokens still decrypt under KEY_V2 alone!
    delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
    expect(decryptTokenWithInfo(doc.accessToken)).toEqual({
      plaintext: 'access_old_123',
      needsReencryption: false,
    });
    expect(decryptTokenWithInfo(doc.refreshToken)).toEqual({
      plaintext: 'refresh_old_456',
      needsReencryption: false,
    });
  });

  it('lazily upgrades legacy tokens during Gmail getStatus endpoint checks', async () => {
    const legacyAccess = encryptLegacyUnprefixed('status_access_abc', KEY_V1);
    const legacyRefresh = encryptLegacyUnprefixed('status_refresh_xyz', KEY_V1);

    process.env.TOKEN_ENCRYPTION_KEY = KEY_V2;
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = KEY_V1;

    const saveMock = vi.fn().mockResolvedValue(true);
    const fakeDoc = {
      userId: 'user_status_test',
      email: 'status@example.com',
      accessToken: legacyAccess,
      refreshToken: legacyRefresh,
      expiresAt: new Date(Date.now() + 3600_000),
      connectedAt: new Date(),
      save: saveMock,
    };

    vi.spyOn(GmailToken, 'findOne').mockResolvedValue(fakeDoc);
    const req = { user: { id: 'user_status_test' } };
    const jsonSpy = vi.fn();
    const res = { json: jsonSpy, status: vi.fn().mockReturnThis() };

    await getStatus(req, res);

    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(fakeDoc.accessToken.startsWith('v2:')).toBe(true);
    expect(fakeDoc.refreshToken.startsWith('v2:')).toBe(true);
    expect(jsonSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        connected: true,
        email: 'status@example.com',
      })
    );
  });
});
