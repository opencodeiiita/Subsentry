# Token Encryption Key Rotation Plan

SubSentry encrypts stored Gmail OAuth access and refresh tokens with AES-256-GCM using `TOKEN_ENCRYPTION_KEY`. The server validates this key at startup and refuses to boot if it is missing, non-hex, or not 32 bytes (64 hex characters).

## Zero-Downtime Rotation Steps

1. **Generate a new 32-byte key**
   Run this locally or in a secure environment:
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

2. **Stage both keys in the deployment environment**
   - Set `TOKEN_ENCRYPTION_KEY_PREVIOUS` to the current active 64-character hex key.
   - Set `TOKEN_ENCRYPTION_KEY` to the newly generated 64-character hex key.

3. **Roll out the server update**
   - New tokens are encrypted immediately using `v2:<iv>:<authTag>:<cipher>` under `TOKEN_ENCRYPTION_KEY`.
   - Existing `GmailToken` records (both `v2:` and legacy unversioned `iv:authTag:cipher` records) fall back to `TOKEN_ENCRYPTION_KEY_PREVIOUS` during `decryptToken` / `decryptTokenWithRotation` and can be re-encrypted with `TOKEN_ENCRYPTION_KEY` on next access.

4. **Backfill remaining stored tokens (optional)**
   - Before removing the old key, run a one-off migration script against `GmailToken` that calls `decryptTokenWithRotation` on each stored `accessToken` and `refreshToken` and saves any record where `rotated === true`.

5. **Retire the previous key**
   - Once all active `GmailToken` records have been re-encrypted (or expired/reconnected), remove `TOKEN_ENCRYPTION_KEY_PREVIOUS` from the environment and restart the server.

## Emergency Key Compromise Procedure

If `TOKEN_ENCRYPTION_KEY` is exposed:
1. Generate a fresh `TOKEN_ENCRYPTION_KEY` immediately and deploy it without setting `TOKEN_ENCRYPTION_KEY_PREVIOUS` if you want to invalidate old ciphertexts, or set `TOKEN_ENCRYPTION_KEY_PREVIOUS` briefly only to run an immediate re-encryption migration.
2. Revoke affected Google OAuth refresh tokens and prompt impacted users to reconnect Gmail.
3. Rotate `GOOGLE_CLIENT_SECRET` and any related deployment credentials at the same time.
