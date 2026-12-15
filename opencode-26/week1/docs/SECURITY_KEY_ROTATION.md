# Issue : #402

# Security Key Rotation Plan

## Overview

SubSentry uses AES-256-GCM encryption to protect stored Gmail access and refresh tokens. The encryption key must be exactly 32 bytes (64 hexadecimal characters).

The application supports key rotation using `TOKEN_ENCRYPTION_KEY` and `TOKEN_ENCRYPTION_KEY_PREVIOUS`. Existing encrypted tokens can be decrypted using the previous key and re-encrypted with the current key when they are accessed.

## 1. Generate a New Encryption Key

Generate a cryptographically secure 32-byte key:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Store the generated key securely. Never commit encryption keys to Git or expose them in logs.

## 2. Configure the New Key

Assume the existing key is **Key A** and the newly generated key is **Key B**.

During rotation, configure:

```env
TOKEN_ENCRYPTION_KEY=KEY_B
TOKEN_ENCRYPTION_KEY_PREVIOUS=KEY_A
```

The application uses Key B for new encryption operations and tries Key A when decrypting older tokens.

## 3. Deploy Without Downtime

1. Back up the existing encryption key securely.
2. Generate Key B.
3. Configure Key B as `TOKEN_ENCRYPTION_KEY`.
4. Move Key A to `TOKEN_ENCRYPTION_KEY_PREVIOUS`.
5. Deploy the updated configuration.
6. Verify that the application starts successfully and Gmail token operations continue working.

Keep both keys available during the migration period.

## 4. Automatic Token Migration

When an existing token is accessed:

1. The application attempts decryption with the current key.
2. If that fails, it attempts decryption with the previous key.
3. If the previous key succeeds, the token is marked for re-encryption.
4. The application encrypts the plaintext token using the current key.
5. The updated encrypted token is saved to the database.

Newly encrypted tokens use the versioned `v2` ciphertext format.

This lazy migration allows existing records to be upgraded as they are used.

## 5. Complete the Rotation

Before removing the previous key:

1. Ensure all active Gmail tokens have been migrated.
2. Check for any remaining records encrypted with the previous key.
3. Migrate dormant records through a controlled database migration, if necessary.
4. Verify that all required tokens decrypt successfully with the new key.
5. Remove `TOKEN_ENCRYPTION_KEY_PREVIOUS`.
6. Deploy the configuration again and verify Gmail operations.

**Important:** Do not remove the previous key while any database records still depend on it.

## 6. Rollback Plan

If problems occur during rotation:

1. Stop further rotation changes.
2. Restore the previous known-good key configuration.
3. Keep both keys available if records have already been re-encrypted.
4. Verify token decryption and Gmail connectivity.
5. Investigate the issue before attempting rotation again.

Never discard old encryption keys until migration and rollback verification are complete.

## 7. Security Best Practices

- Use cryptographically secure random key generation.
- Keep encryption keys in environment variables or a secure secrets manager.
- Never commit real keys to source control.
- Never log plaintext tokens, encryption keys, or sensitive credentials.
- Restrict access to production secrets.
- Maintain secure backups of keys during rotation.
- Validate key length and hexadecimal format at application startup.
