# Token Encryption Key Enforcement & Rotation Runbook

## Overview
Gmail OAuth tokens are encrypted at rest with AES-256-GCM using `TOKEN_ENCRYPTION_KEY` (exactly 32 bytes / 64 hex characters). The server validates this key on startup and fails fast if it is missing or malformed.

Generate a new key:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

## Zero-Downtime Key Rotation
1. **Stage the new key:** Set `TOKEN_ENCRYPTION_KEY_PREVIOUS` to the current active 64-hex key and set `TOKEN_ENCRYPTION_KEY` to the newly generated 64-hex key.
2. **Deploy:** Restart the backend; `decryptTokenWithRotation()` decrypts existing `v2:` and legacy `iv:tag:cipher` records using `TOKEN_ENCRYPTION_KEY_PREVIOUS` and returns a `v2:` re-encrypted payload for lazy persistence.
3. **Retire the old key:** Once all active `GmailToken` records have been re-encrypted (or migrated via a one-off script), remove `TOKEN_ENCRYPTION_KEY_PREVIOUS` from the environment.
