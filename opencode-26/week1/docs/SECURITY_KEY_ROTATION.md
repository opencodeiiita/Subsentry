# Token Encryption Key Rotation Runbook

`SubSentry` encrypts stored Gmail OAuth tokens with **AES-256-GCM** using a mandatory 32-byte (64-hex-character) `TOKEN_ENCRYPTION_KEY`. The server fails fast at startup if `TOKEN_ENCRYPTION_KEY` is missing, non-hex, or not exactly 32 bytes.

## Ciphertext Formats
- **Current format:** `v2:<iv_hex>:<auth_tag_hex>:<ciphertext_hex>`
- **Legacy format (supported for migration):** `<iv_hex>:<auth_tag_hex>:<ciphertext_hex>`

## Zero-Downtime Rotation Steps
1. **Generate a new 32-byte hex key:**
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
2. **Stage both keys in your deployment environment:**
   - Set `TOKEN_ENCRYPTION_KEY_PREVIOUS` to the current active `TOKEN_ENCRYPTION_KEY`.
   - Set `TOKEN_ENCRYPTION_KEY` to the newly generated key.
3. **Restart / deploy the server:**
   - Startup validation verifies both keys are valid 64-hex-character strings.
   - New tokens are encrypted with the new `TOKEN_ENCRYPTION_KEY` (`v2:` prefix).
   - Existing `v2:` and legacy 3-part tokens continue to decrypt seamlessly via `TOKEN_ENCRYPTION_KEY_PREVIOUS` and can be re-encrypted with `reencryptToken()`.
4. **Retire the old key:**
   - Once all active `GmailToken` records have been re-encrypted (or rotated via a migration script), remove `TOKEN_ENCRYPTION_KEY_PREVIOUS` from the environment and redeploy.
