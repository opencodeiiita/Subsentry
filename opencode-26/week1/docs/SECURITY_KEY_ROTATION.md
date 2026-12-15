# OAuth Token Encryption & Zero-Downtime Key Rotation Plan

## Overview

SubSentry encrypts stored Gmail OAuth `accessToken` and `refreshToken` values at rest in MongoDB (`GmailToken` collection) using **AES-256-GCM** (`opencode-26/week1/server/src/config/gmail.config.js`).

### Key & Ciphertext Specification

| Property | Requirement |
| --- | --- |
| **Algorithm** | `aes-256-gcm` (16-byte random IV, 16-byte authentication tag) |
| **Primary Key (`TOKEN_ENCRYPTION_KEY`)** | **Mandatory** 64-character hexadecimal string (decodes to 32 bytes) |
| **Previous Key (`TOKEN_ENCRYPTION_KEY_PREVIOUS`)** | **Optional** 64-character hexadecimal string (32 bytes) used only during rotation windows |
| **Current Envelope Format** | `v2:<ivHex>:<authTagHex>:<ciphertextHex>` |
| **Legacy Envelope Format** | `<ivHex>:<authTagHex>:<ciphertextHex>` (supported for backward-compatible reads and upgraded lazily to `v2:`) |

### Fail-Fast Startup Enforcement

- `getEncryptionKey()` validates that `TOKEN_ENCRYPTION_KEY` is non-empty, matches `/^[0-9a-fA-F]{64}$/`, and decodes to 32 bytes.
- There are **no** fallback derivations from `GOOGLE_CLIENT_SECRET` or hardcoded default strings.
- `server.js` calls `validateStartupConfig()` before connecting to MongoDB or binding the HTTP port, terminating immediately with a clear diagnostic message if `TOKEN_ENCRYPTION_KEY` (or a set `TOKEN_ENCRYPTION_KEY_PREVIOUS`) is invalid.

---

## Zero-Downtime Key Rotation Procedure

Follow these steps to rotate `TOKEN_ENCRYPTION_KEY` without forcing users to re-authorize Gmail OAuth:

### Step 1: Generate a New 32-Byte Key

Generate a cryptographically random 256-bit (64 hex character) key:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Store this value securely in your secret manager (do not commit it to Git).

### Step 2: Stage Previous & New Keys in Environment Variables

Update your deployment environment variables so both the old and new keys are present:

```env
TOKEN_ENCRYPTION_KEY=<NEW_64_HEX_CHAR_KEY>
TOKEN_ENCRYPTION_KEY_PREVIOUS=<OLD_64_HEX_CHAR_KEY>
```

### Step 3: Perform a Rolling Restart

Deploy / restart the backend server instances:
- All **new** Gmail OAuth connections and token refreshes immediately encrypt using `TOKEN_ENCRYPTION_KEY` in `v2:<iv>:<tag>:<cipher>` format.
- Existing `GmailToken` records (both `v2:` payloads encrypted under the old key and legacy unprefixed `<iv>:<tag>:<cipher>` payloads) are decrypted using `TOKEN_ENCRYPTION_KEY_PREVIOUS` and **lazily re-encrypted** under `TOKEN_ENCRYPTION_KEY` on next access or token refresh.

### Step 4: Verify Migration & Retire `TOKEN_ENCRYPTION_KEY_PREVIOUS`

1. Confirm all active `GmailToken` documents in MongoDB start with `v2:` and decrypt cleanly under `TOKEN_ENCRYPTION_KEY` alone (or run a one-off maintenance script to re-encrypt any dormant accounts that have not synced during the rotation window).
2. Remove `TOKEN_ENCRYPTION_KEY_PREVIOUS` from your environment configuration and restart the service.

---

## Emergency Rotation (Suspected Key Compromise)

If `TOKEN_ENCRYPTION_KEY` is suspected compromised:
1. Immediately replace `TOKEN_ENCRYPTION_KEY` with a freshly generated 64-hex-char key **without** setting `TOKEN_ENCRYPTION_KEY_PREVIOUS`.
2. Revoke existing Google OAuth refresh tokens via Google Cloud / OAuth revocation endpoints and purge stale `GmailToken` documents so users re-authenticate with fresh tokens encrypted solely under the new key.
