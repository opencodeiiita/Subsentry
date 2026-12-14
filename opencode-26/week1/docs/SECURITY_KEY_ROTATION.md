# Token Encryption Key Rotation

SubSentry encrypts stored Gmail OAuth tokens with AES-256-GCM. The active key
comes from `TOKEN_ENCRYPTION_KEY` (64 hex chars = 32 bytes). This document
describes how to rotate that key with **zero downtime**.

## Key format

- `TOKEN_ENCRYPTION_KEY` — **required**. Exactly 64 hexadecimal characters.
  Generate with:

  ```bash
  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  ```

- `TOKEN_ENCRYPTION_KEY_PREVIOUS` — **optional**. The old key, kept only while
  legacy ciphertext still exists in the database.

The server **refuses to start** if `TOKEN_ENCRYPTION_KEY` is missing, non-hex,
or not exactly 64 characters. There is no fallback key.

## Ciphertext versions

| Format | Meaning |
|---|---|
| `v2:<iv>:<authTag>:<data>` | Current versioned format (encrypted with `TOKEN_ENCRYPTION_KEY`) |
| `<iv>:<authTag>:<data>` | Legacy format (pre-versioning records) |

## Rotation procedure

1. **Generate the new key** (do not reuse the old one):

   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

2. **Update `.env` for a rolling deploy:**

   ```
   TOKEN_ENCRYPTION_KEY=<new key>
   TOKEN_ENCRYPTION_KEY_PREVIOUS=<old key>
   ```

   New writes are encrypted with the new key (`v2:` format). Legacy records
   still decrypt because the previous key is configured.

3. **Deploy** the new code + env to all instances.

4. **Lazy migration:** the next time a legacy token is used
   (`emailFetcher.getValidAccessToken`), it is transparently decrypted and
   re-saved in `v2:` format. `refreshToken` flows already re-encrypt on every
   refresh, so they migrate automatically.

5. **Verify** there are no remaining legacy rows (optional):

   ```js
   // in a mongoose shell
   db.gmailtokens.find({ accessToken: { $not: /^v2:/ } })
   ```

6. **Remove `TOKEN_ENCRYPTION_KEY_PREVIOUS`** once all records are `v2:` and
   restart. Legacy ciphertext that was never touched will then fail to
   decrypt — users affected can simply reconnect Gmail.

## Failure modes

- Missing/malformed `TOKEN_ENCRYPTION_KEY` → server exits at startup
  (`validateTokenEncryptionConfig`).
- `TOKEN_ENCRYPTION_KEY_PREVIOUS` set but malformed → same startup failure.
- Legacy token with no matching current/previous key → decrypt throws
  `Failed to decrypt token: authentication failed`; the API layer treats it
  as an invalid stored token and asks the user to reconnect.
