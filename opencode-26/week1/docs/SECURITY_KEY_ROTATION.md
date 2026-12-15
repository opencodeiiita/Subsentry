# Token Encryption and Key Rotation

## Encryption Configuration

Gmail OAuth tokens are encrypted at rest using AES-256-GCM.

TOKEN_ENCRYPTION_KEY is required and must contain exactly
64 hexadecimal characters representing 32 bytes.

Generate a secure random key using:

    node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

Store keys securely using environment variables or a secret manager.
Never commit encryption keys or real OAuth tokens.

Missing or malformed keys prevent server startup.

## Key Rotation

TOKEN_ENCRYPTION_KEY_PREVIOUS is an optional secondary
decryption key.

For a rolling deployment without planned downtime:

1. Deploy the rotation-compatible application to all instances.
2. Generate a new encryption key.
3. Configure the new key as the secondary key on all instances
   while keeping the existing primary key unchanged.
4. After all instances can read both keys, promote the new key
   to TOKEN_ENCRYPTION_KEY and retain the old key as
   TOKEN_ENCRYPTION_KEY_PREVIOUS.
5. Complete the rolling deployment across all instances.
6. Stored tokens are lazily re-encrypted when accessed.
7. Verify that all stored tokens use the current key, including
   inactive accounts, before removing the previous key.

During the rolling transition, instances may temporarily
re-encrypt tokens using either key. Keep both keys available
until the deployment and migration are complete.

## Legacy Compatibility

The existing iv:authTag:ciphertext format is preserved.

Decryption first attempts the current key and then the
configured previous key.

Legacy tokens encrypted with an unavailable key require
Gmail reconnection.

Tokens previously protected by an insecure default key should
be revoked and replaced rather than trusted.

## Concurrent Updates

Rotation uses a conditional database update matching the
original stored ciphertext.

If another request changes the record during rotation,
the operation fails without overwriting the newer ciphertext.

The request can be retried using a fresh database record.

## Rollback

Retain both keys securely until migration is complete.
A rollback must use a rotation-compatible application and
preserve access to both keys.

## Testing

Run the token encryption unit tests:

    node --test tests/tokenCrypto.test.js

Tests cover configuration validation, encryption round trips,
legacy ciphertext, tampering, key rotation, mixed-key records
and mocked concurrent database updates.

Live MongoDB concurrency and multi-instance deployment
testing are not covered by these unit tests.
