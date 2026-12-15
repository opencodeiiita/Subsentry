# Token Encryption Key Rotation

SubSentry encrypts Gmail OAuth tokens at rest with AES-256-GCM. The active
key is provided via `TOKEN_ENCRYPTION_KEY` (64 hex characters = 32 bytes).
This document describes how to rotate that key with **zero downtime**.

## Key format

- `TOKEN_ENCRYPTION_KEY` — required, 64 hex chars. The server refuses to
  start if it is missing, non-hex, or the wrong length.
- `TOKEN_ENCRYPTION_KEY_PREVIOUS` — optional, same format. While set, the
  server can still decrypt tokens written under the previous key.

Generate a new key:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

## Rotation procedure

1. **Generate** a new 32-byte key (command above).
2. **Deploy** the new key as `TOKEN_ENCRYPTION_KEY` and move the *old* key
   value into `TOKEN_ENCRYPTION_KEY_PREVIOUS`. Restart the server.
   - All **new** encryptions use the new key (`v2:` ciphertexts).
   - Existing tokens keep decrypting via the previous key.
3. **Wait for lazy migration.** Whenever a stored token is used
   (`emailFetcher`), legacy ciphertexts that decrypt through the previous
   key are transparently re-encrypted under the current key and saved.
   Token refreshes (`encryptToken` on OAuth refresh) also write `v2:`
   ciphertexts immediately.
4. **Verify** migration is complete: scan `gmailtokens` for documents whose
   `accessToken`/`refreshToken` does not start with `v2:`. When none remain,
   proceed.
5. **Remove** `TOKEN_ENCRYPTION_KEY_PREVIOUS` and restart. Tokens that still
   depended on the old key will now fail decryption — users affected should
   reconnect Gmail (the app already handles invalid tokens by prompting
   reconnection).

## Rollback

If the new key causes problems, swap `TOKEN_ENCRYPTION_KEY` and
`TOKEN_ENCRYPTION_KEY_PREVIOUS` back and restart. `v2:` ciphertexts written
under the new key remain decryptable as long as the new key is kept in
`TOKEN_ENCRYPTION_KEY_PREVIOUS`.

## Notes

- Never commit real keys; `envExample` documents the variables only.
- The legacy unversioned format (`iv:tag:cipher`) is still accepted during
  migration but is never written anymore.
