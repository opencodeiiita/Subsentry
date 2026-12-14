import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  encryptToken,
  decryptToken,
  decryptTokenWithRotation,
  validateEncryptionConfig,
} from '../src/config/gmail.config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverRoot = path.resolve(__dirname, '..');

const KEY_V1 = 'a'.repeat(64);
const KEY_V2 = 'b'.repeat(64);

const withEnv = (overrides, fn) => {
  const previous = {};
  for (const key of Object.keys(overrides)) {
    previous[key] = process.env[key];
    if (overrides[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = overrides[key];
    }
  }

  try {
    return fn();
  } finally {
    for (const key of Object.keys(overrides)) {
      if (previous[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous[key];
      }
    }
  }
};

const encryptLegacyFormat = (plaintext, hexKey) => {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(hexKey, 'hex'), iv);
  let encrypted = cipher.update(plaintext, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
};

test('missing TOKEN_ENCRYPTION_KEY throws explicit error even if GOOGLE_CLIENT_SECRET is set', () => {
  withEnv(
    {
      TOKEN_ENCRYPTION_KEY: undefined,
      TOKEN_ENCRYPTION_KEY_PREVIOUS: undefined,
      GOOGLE_CLIENT_SECRET: 'some-google-client-secret',
    },
    () => {
      assert.throws(() => validateEncryptionConfig(), /TOKEN_ENCRYPTION_KEY is required/);
      assert.throws(() => encryptToken('secret-token'), /TOKEN_ENCRYPTION_KEY is required/);
    }
  );
});

test('non-hex 64-char TOKEN_ENCRYPTION_KEY fails validation', () => {
  const nonHexKey = 'z'.repeat(64);
  withEnv(
    {
      TOKEN_ENCRYPTION_KEY: nonHexKey,
      TOKEN_ENCRYPTION_KEY_PREVIOUS: undefined,
    },
    () => {
      assert.throws(
        () => validateEncryptionConfig(),
        /TOKEN_ENCRYPTION_KEY must be exactly 64 valid hexadecimal characters/
      );
    }
  );
});

test('wrong-length TOKEN_ENCRYPTION_KEY fails validation', () => {
  for (const badKey of ['ab'.repeat(16), 'a'.repeat(63), 'a'.repeat(66)]) {
    withEnv(
      {
        TOKEN_ENCRYPTION_KEY: badKey,
        TOKEN_ENCRYPTION_KEY_PREVIOUS: undefined,
      },
      () => {
        assert.throws(
          () => validateEncryptionConfig(),
          /TOKEN_ENCRYPTION_KEY must be exactly 64 valid hexadecimal characters/
        );
      }
    );
  }
});

test('malformed TOKEN_ENCRYPTION_KEY_PREVIOUS fails validation', () => {
  withEnv(
    {
      TOKEN_ENCRYPTION_KEY: KEY_V2,
      TOKEN_ENCRYPTION_KEY_PREVIOUS: 'not-valid-hex',
    },
    () => {
      assert.throws(
        () => validateEncryptionConfig(),
        /TOKEN_ENCRYPTION_KEY_PREVIOUS must be exactly 64 valid hexadecimal characters/
      );
    }
  );
});

test('encryptToken and decryptToken round-trip with v2 versioned prefix', () => {
  withEnv(
    {
      TOKEN_ENCRYPTION_KEY: KEY_V2,
      TOKEN_ENCRYPTION_KEY_PREVIOUS: undefined,
    },
    () => {
      validateEncryptionConfig();
      const plaintext = 'ya29.a0AfH6SMC-example-oauth-token';
      const ciphertext = encryptToken(plaintext);

      assert.ok(ciphertext.startsWith('v2:'));
      assert.equal(ciphertext.split(':').length, 4);
      assert.equal(decryptToken(ciphertext), plaintext);

      const meta = decryptTokenWithRotation(ciphertext);
      assert.equal(meta.plaintext, plaintext);
      assert.equal(meta.rotated, false);
      assert.equal(meta.reencryptedToken, ciphertext);
    }
  );
});

test('rotates legacy unversioned iv:tag:cipher encrypted with TOKEN_ENCRYPTION_KEY_PREVIOUS', () => {
  const plaintext = '1//0g-legacy-refresh-token';
  const legacyCiphertext = encryptLegacyFormat(plaintext, KEY_V1);

  withEnv(
    {
      TOKEN_ENCRYPTION_KEY: KEY_V2,
      TOKEN_ENCRYPTION_KEY_PREVIOUS: KEY_V1,
    },
    () => {
      assert.equal(decryptToken(legacyCiphertext), plaintext);

      const result = decryptTokenWithRotation(legacyCiphertext);
      assert.equal(result.plaintext, plaintext);
      assert.equal(result.rotated, true);
      assert.ok(result.reencryptedToken.startsWith('v2:'));

      // Re-encrypted token decrypts cleanly without the previous key
      withEnv({ TOKEN_ENCRYPTION_KEY_PREVIOUS: undefined }, () => {
        assert.equal(decryptToken(result.reencryptedToken), plaintext);
      });
    }
  );
});

test('rotates v2 ciphertext encrypted with TOKEN_ENCRYPTION_KEY_PREVIOUS', () => {
  let oldV2Ciphertext;
  withEnv(
    {
      TOKEN_ENCRYPTION_KEY: KEY_V1,
      TOKEN_ENCRYPTION_KEY_PREVIOUS: undefined,
    },
    () => {
      oldV2Ciphertext = encryptToken('refresh-token-v1');
    }
  );

  withEnv(
    {
      TOKEN_ENCRYPTION_KEY: KEY_V2,
      TOKEN_ENCRYPTION_KEY_PREVIOUS: KEY_V1,
    },
    () => {
      const result = decryptTokenWithRotation(oldV2Ciphertext);
      assert.equal(result.plaintext, 'refresh-token-v1');
      assert.equal(result.rotated, true);
      assert.ok(result.reencryptedToken.startsWith('v2:'));

      withEnv({ TOKEN_ENCRYPTION_KEY_PREVIOUS: undefined }, () => {
        assert.equal(decryptToken(result.reencryptedToken), 'refresh-token-v1');
      });
    }
  );
});

test('tampered ciphertext fails decryption even when previous key is configured', () => {
  withEnv(
    {
      TOKEN_ENCRYPTION_KEY: KEY_V2,
      TOKEN_ENCRYPTION_KEY_PREVIOUS: KEY_V1,
    },
    () => {
      const ciphertext = encryptToken('sensitive-token');
      const parts = ciphertext.split(':');
      parts[3] = '00'.repeat(parts[3].length / 2);
      const tampered = parts.join(':');

      assert.throws(() => decryptToken(tampered));
    }
  );
});

test('server refuses to start when TOKEN_ENCRYPTION_KEY is missing or malformed', () => {
  const serverEntry = path.join(serverRoot, 'src', 'server.js');
  const childEnv = {
    ...process.env,
    MONGO_URI: 'mongodb://127.0.0.1:27017/subsentry_test',
  };
  delete childEnv.TOKEN_ENCRYPTION_KEY;
  delete childEnv.TOKEN_ENCRYPTION_KEY_PREVIOUS;
  delete childEnv.SKIP_STARTUP_VALIDATION;
  childEnv.NODE_ENV = 'production';

  const missingResult = spawnSync(process.execPath, [serverEntry], {
    cwd: serverRoot,
    env: childEnv,
    encoding: 'utf8',
  });

  assert.notEqual(missingResult.status, 0);
  assert.match(missingResult.stderr, /TOKEN_ENCRYPTION_KEY is required/);

  const malformedResult = spawnSync(process.execPath, [serverEntry], {
    cwd: serverRoot,
    env: { ...childEnv, TOKEN_ENCRYPTION_KEY: 'z'.repeat(64) },
    encoding: 'utf8',
  });

  assert.notEqual(malformedResult.status, 0);
  assert.match(malformedResult.stderr, /64 valid hexadecimal characters/);
});
