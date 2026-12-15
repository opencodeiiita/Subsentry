# Rotating the token encryption key

SubSentry stores Gmail access and refresh tokens encrypted with AES-256-GCM. The key comes from `TOKEN_ENCRYPTION_KEY`.

## The key

- `TOKEN_ENCRYPTION_KEY` is required. It must be exactly 64 hex characters (32 bytes).
- The server refuses to start if the key is missing, has the wrong length, or contains non-hex characters. There is no fallback key.
- Generate one with:

  ```bash
  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  ```

- Keep it in the environment or your host's secret store. Never commit it.

## Ciphertext format

New tokens are stored as `v2:<iv>:<authTag>:<ciphertext>`. Tokens written before this change use the legacy `<iv>:<authTag>:<ciphertext>` format. Both still decrypt.

## Rotating with zero downtime

1. Generate a new key (command above).
2. Set the variables on every server instance at the same time:
   - `TOKEN_ENCRYPTION_KEY` = the new key
   - `TOKEN_ENCRYPTION_KEY_PREVIOUS` = the old key
3. Restart or redeploy. New tokens are encrypted with the new key. Existing tokens are decrypted with the old key and, the next time each user's Gmail token is used, re-encrypted with the new key and saved. Legacy-format tokens are upgraded the same way.
4. Re-encrypt everything still on the old key, so you don't have to wait for every user to come back:

   ```bash
   npm run tokens:reencrypt -- --dry-run   # counts tokens, writes nothing
   npm run tokens:reencrypt
   ```

   It prints how many tokens were checked, re-encrypted, already current, or failed. A failed token can't be decrypted with either key; that user will be asked to reconnect Gmail. The script exits with code 1 if any failed. It is safe to run more than once.
5. Remove `TOKEN_ENCRYPTION_KEY_PREVIOUS` and restart.

## Rules

- `TOKEN_ENCRYPTION_KEY_PREVIOUS` must differ from `TOKEN_ENCRYPTION_KEY`, or the server will not start.
- Only one previous key is supported. Finish one rotation (step 5) before starting the next.
- If a key leaks, rotate straight away, then remove the previous key as soon as you can and accept that some users will need to reconnect Gmail.
