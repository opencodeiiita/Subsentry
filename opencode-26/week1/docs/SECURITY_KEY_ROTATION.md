# Token Encryption Key Rotation Runbook

SubSentry encrypts stored Gmail OAuth tokens with **AES-256-GCM** using a mandatory 32-byte (64-hex-character) `TOKEN_ENCRYPTION_KEY`. No fallback or default key is permitted; the server fails fast on startup if `TOKEN_ENCRYPTION_KEY` is missing, non-hex, or not 32 bytes.

## Ciphertext Formats
- **Current (versioned):** `v2:<ivHex>:<authTagHex>:<cipherHex>`
- **Legacy (pre-rotation):** `<ivHex>:<authTagHex>:<cipherHex>`

Both formats are accepted by `decryptToken()` and `decryptTokenWithRotation()`.

## Zero-Downtime Rotation Procedure

1. **Generate a new 32-byte hex key:**
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

2. **Deploy dual-key configuration:**
   - Move the existing key value to `TOKEN_ENCRYPTION_KEY_PREVIOUS`.
   - Set `TOKEN_ENCRYPTION_KEY` to the newly generated key.
   - Restart / roll the server instances.

3. **Re-encrypt stored `GmailToken` records:**
   - **Lazy rotation:** On read, `decryptTokenWithRotation(ciphertext)` transparently decrypts with `TOKEN_ENCRYPTION_KEY_PREVIOUS` (or legacy format) and returns `{ plaintext, rotated: true, reencrypted }` so callers can persist `reencrypted` under the new `v2:` key.
   - **Batch backfill (recommended before retiring old key):** Iterate over `GmailToken` documents where `accessToken` or `refreshToken` does not decrypt with the primary key (or lacks the `v2:` prefix), call `decryptTokenWithRotation()`, and save the re-encrypted values.

4. **Verify and retire the previous key:**
   - Confirm all stored tokens decrypt with `TOKEN_ENCRYPTION_KEY` alone.
   - Remove `TOKEN_ENCRYPTION_KEY_PREVIOUS` from the environment and restart the server.
