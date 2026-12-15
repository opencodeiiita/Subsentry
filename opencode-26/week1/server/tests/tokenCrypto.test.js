import crypto from 'node:crypto';
import fs from 'node:fs';
import { google } from 'googleapis';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CIPHERTEXT_VERSION,
  decryptToken,
  decryptTokenWithMetadata,
  encryptToken,
  getEncryptionKey,
  validateEncryptionConfig,
} from '../src/config/gmail.config.js';
import { GmailToken } from '../src/models/GmailToken.js';
import { startServer, validateStartupConfig } from '../src/server.js';
import { fetchTransactionalEmails } from '../src/services/emailFetcher.js';

const KEY_V1 = '11'.repeat(32);
const KEY_V2 = '22'.repeat(32);

const encryptLegacyFormat = (plaintext, hexKey) => {
  const key = Buffer.from(hexKey, 'hex');
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  let encrypted = cipher.update(plaintext, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
};

describe('Strict Token-Encryption Key Enforcement & Rotation', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.TOKEN_ENCRYPTION_KEY = KEY_V1;
    delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
    process.env.GOOGLE_CLIENT_SECRET = 'some-oauth-client-secret';
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe('Key enforcement and fail-fast startup validation', () => {
    it('throws when TOKEN_ENCRYPTION_KEY is missing or empty', () => {
      delete process.env.TOKEN_ENCRYPTION_KEY;
      expect(() => getEncryptionKey()).toThrow(/TOKEN_ENCRYPTION_KEY/);

      process.env.TOKEN_ENCRYPTION_KEY = '   ';
      expect(() => validateEncryptionConfig()).toThrow(/TOKEN_ENCRYPTION_KEY/);
    });

    it('throws when TOKEN_ENCRYPTION_KEY is not 32 bytes (64 hex chars)', () => {
      process.env.TOKEN_ENCRYPTION_KEY = 'ab'.repeat(16); // 16 bytes
      expect(() => getEncryptionKey()).toThrow(/64 valid hexadecimal characters/);

      process.env.TOKEN_ENCRYPTION_KEY = 'ab'.repeat(33); // 33 bytes
      expect(() => getEncryptionKey()).toThrow(/64 valid hexadecimal characters/);
    });

    it('rejects 64-character strings containing non-hex characters instead of silently truncating', () => {
      process.env.TOKEN_ENCRYPTION_KEY = `${'a'.repeat(62)}zz`;
      expect(() => getEncryptionKey()).toThrow(/64 valid hexadecimal characters/);

      process.env.TOKEN_ENCRYPTION_KEY = `zz${'a'.repeat(62)}`;
      expect(() => getEncryptionKey()).toThrow(/64 valid hexadecimal characters/);
    });

    it('refuses server startup when TOKEN_ENCRYPTION_KEY is missing or malformed', async () => {
      delete process.env.TOKEN_ENCRYPTION_KEY;
      expect(() => validateStartupConfig()).toThrow(/TOKEN_ENCRYPTION_KEY/);
      await expect(startServer()).rejects.toThrow(/TOKEN_ENCRYPTION_KEY/);

      process.env.TOKEN_ENCRYPTION_KEY = 'not-a-valid-hex-key';
      await expect(startServer()).rejects.toThrow(/TOKEN_ENCRYPTION_KEY/);
    });

    it('contains no hardcoded default-key fallback in gmail.config.js', () => {
      const configSource = fs.readFileSync(
        new URL('../src/config/gmail.config.js', import.meta.url),
        'utf8'
      );
      expect(configSource).not.toContain('default-key');
    });
  });

  describe('Encryption round-trip & versioned envelope format', () => {
    it('encrypts with v2:<iv>:<tag>:<cipher> prefix and decrypts cleanly', () => {
      const secretRefreshToken = '1//0gTestRefreshTokenValue_XYZ';
      const ciphertext = encryptToken(secretRefreshToken);

      expect(ciphertext.startsWith(`${CIPHERTEXT_VERSION}:`)).toBe(true);
      expect(ciphertext.split(':')).toHaveLength(4);
      expect(decryptToken(ciphertext)).toBe(secretRefreshToken);

      const meta = decryptTokenWithMetadata(ciphertext);
      expect(meta).toEqual({
        plaintext: secretRefreshToken,
        rotated: false,
        needsReEncrypt: false,
      });
    });

    it('rejects tampered ciphertext or authentication tags', () => {
      const ciphertext = encryptToken('ya29.access-token-secret');
      const parts = ciphertext.split(':');
      const flippedByte = parts[3].startsWith('00') ? 'ff' : '00';
      parts[3] = flippedByte + parts[3].slice(2);

      expect(() => decryptToken(parts.join(':'))).toThrow();
    });
  });

  describe('Key rotation with TOKEN_ENCRYPTION_KEY_PREVIOUS & lazy re-encryption', () => {
    it('decrypts v2 tokens encrypted with TOKEN_ENCRYPTION_KEY_PREVIOUS and flags for re-encryption', () => {
      process.env.TOKEN_ENCRYPTION_KEY = KEY_V1;
      const tokenEncryptedWithOldKey = encryptToken('refresh-token-v1');

      // Rotate to KEY_V2 while keeping KEY_V1 as previous
      process.env.TOKEN_ENCRYPTION_KEY = KEY_V2;
      process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = KEY_V1;

      const meta = decryptTokenWithMetadata(tokenEncryptedWithOldKey);
      expect(meta.plaintext).toBe('refresh-token-v1');
      expect(meta.rotated).toBe(true);
      expect(meta.needsReEncrypt).toBe(true);
      expect(decryptToken(tokenEncryptedWithOldKey)).toBe('refresh-token-v1');
    });

    it('decrypts legacy unprefixed (iv:tag:cipher) tokens encrypted under TOKEN_ENCRYPTION_KEY_PREVIOUS', () => {
      const legacyCiphertext = encryptLegacyFormat('legacy-refresh-token', KEY_V1);

      process.env.TOKEN_ENCRYPTION_KEY = KEY_V2;
      process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = KEY_V1;

      const meta = decryptTokenWithMetadata(legacyCiphertext);
      expect(meta.plaintext).toBe('legacy-refresh-token');
      expect(meta.rotated).toBe(true);
      expect(meta.needsReEncrypt).toBe(true);
    });

    it('fails decryption if TOKEN_ENCRYPTION_KEY_PREVIOUS is removed before re-encryption', () => {
      process.env.TOKEN_ENCRYPTION_KEY = KEY_V1;
      const oldCiphertext = encryptToken('secret-token');

      process.env.TOKEN_ENCRYPTION_KEY = KEY_V2;
      delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;

      expect(() => decryptToken(oldCiphertext)).toThrow();
    });

    it('lazily re-encrypts GmailToken records under the active key on next use', async () => {
      const legacyAccess = encryptLegacyFormat('ya29.live-access-token', KEY_V1);
      const legacyRefresh = encryptLegacyFormat('1//0g-live-refresh-token', KEY_V1);

      process.env.TOKEN_ENCRYPTION_KEY = KEY_V2;
      process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = KEY_V1;

      const saveMock = vi.fn().mockResolvedValue(true);
      const storedDoc = {
        userId: 'user_rotation_1',
        accessToken: legacyAccess,
        refreshToken: legacyRefresh,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        save: saveMock,
      };

      vi.spyOn(GmailToken, 'findOne').mockResolvedValue(storedDoc);
      vi.spyOn(google, 'gmail').mockReturnValue({
        users: {
          messages: {
            list: vi.fn().mockResolvedValue({
              data: { messages: [], resultSizeEstimate: 0 },
            }),
          },
        },
      });

      await fetchTransactionalEmails('user_rotation_1');

      expect(saveMock).toHaveBeenCalledTimes(1);
      expect(storedDoc.accessToken.startsWith('v2:')).toBe(true);
      expect(storedDoc.refreshToken.startsWith('v2:')).toBe(true);

      // Remove previous key and verify both re-encrypted tokens decrypt with KEY_V2 alone
      delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
      expect(decryptToken(storedDoc.accessToken)).toBe('ya29.live-access-token');
      expect(decryptToken(storedDoc.refreshToken)).toBe('1//0g-live-refresh-token');
    });
  });
});
