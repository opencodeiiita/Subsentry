# SubSentry Token Encryption Key Rotation Guide

This guide explains how to generate, enforce, and rotate `TOKEN_ENCRYPTION_KEY` in `opencode-26/Jan-phase/server` with **zero downtime** and without invalidating active user Gmail OAuth connections.

---

## 1. Key Requirements & Generation

SubSentry encrypts stored Gmail OAuth access and refresh tokens (`GmailToken` records) using **AES-256-GCM** with a random 16-byte IV and a 16-byte authentication tag.

- `TOKEN_ENCRYPTION_KEY` is **mandatory**. The server validates it on startup (`server.js`) and refuses to boot if it is missing, not valid hexadecimal, or not exactly 32 bytes (64 hex characters).
- No fallback keys (`GOOGLE_CLIENT_SECRET`, `'default-key'`, or any hardcoded default) are ever used.

Generate a cryptographically secure 32-byte key:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

---

## 2. Ciphertext Format

- **Current format (versioned):** `v2:<ivHex>:<authTagHex>:<ciphertextHex>`
- **Legacy format (unversioned):** `<ivHex>:<authTagHex>:<ciphertextHex>`

During decryption:
1. SubSentry attempts to decrypt with `TOKEN_ENCRYPTION_KEY` first.
2. If decryption fails and `TOKEN_ENCRYPTION_KEY_PREVIOUS` is configured, SubSentry falls back to decrypting with `TOKEN_ENCRYPTION_KEY_PREVIOUS`.
3. Any token decrypted with `TOKEN_ENCRYPTION_KEY_PREVIOUS` (or stored in the legacy unversioned format) is flagged for **lazy re-encryption** and immediately re-encrypted with `TOKEN_ENCRYPTION_KEY` in `v2:` format on next use.

---

## 3. Zero-Downtime Rotation Procedure

### Phase 1: Generate the New Key
Generate a fresh 64-hex-char key (`NEW_KEY`) using the command in Section 1. Never reuse a previous key.

### Phase 2: Dual-Key Rollout
Update your secret manager / environment variables so both keys are present:

```env
TOKEN_ENCRYPTION_KEY=<NEW_KEY>
TOKEN_ENCRYPTION_KEY_PREVIOUS=<OLD_KEY>
```

Deploy/restart the backend server:
- Startup validation verifies both keys are valid 64-character hex strings (32 bytes).
- All newly created or refreshed `GmailToken` records are encrypted with `NEW_KEY` using the `v2:` prefix.
- Existing records (both legacy `iv:tag:cipher` and `v2:` encrypted under `OLD_KEY`) continue decrypting seamlessly via `TOKEN_ENCRYPTION_KEY_PREVIOUS` and are lazily re-encrypted to `v2:` under `NEW_KEY` as users access Gmail features.

### Phase 3: Optional Batch Re-Encryption for Inactive Users
If you want to retire `OLD_KEY` before every user logs in again, run a one-off maintenance pass against `GmailToken` documents using `reencryptIfNeeded()` from `src/config/gmail.config.js`:

1. Iterate through all `GmailToken` documents in MongoDB.
2. Run `reencryptIfNeeded(doc.accessToken)` and `reencryptIfNeeded(doc.refreshToken)`.
3. If `rotated === true`, persist the new `encryptedToken` values to MongoDB.

### Phase 4: Verify Migration & Retire the Previous Key
1. Confirm all `GmailToken` documents use the `v2:` prefix and decrypt cleanly with `NEW_KEY` alone.
2. Remove `TOKEN_ENCRYPTION_KEY_PREVIOUS` from your environment / secret manager.
3. Restart the server and verify startup succeeds with only `TOKEN_ENCRYPTION_KEY` set.

---

## 4. Emergency Key Compromise Response

If `TOKEN_ENCRYPTION_KEY` is suspected to be leaked:

1. **Do not** set the compromised key as `TOKEN_ENCRYPTION_KEY_PREVIOUS` longer than necessary — rotate immediately to a brand-new `TOKEN_ENCRYPTION_KEY`.
2. Revoke existing Google OAuth refresh tokens (or delete affected `GmailToken` records) so users reconnect Gmail under the new key.
3. Audit access logs and rotate `GOOGLE_CLIENT_SECRET` as well if the environment itself was exposed.

---

## 5. Verification Checklist

- [ ] `TOKEN_ENCRYPTION_KEY` is 64 hex characters (32 bytes) generated from a CSPRNG.
- [ ] Server fails fast on startup if `TOKEN_ENCRYPTION_KEY` is missing, non-hex, or wrong length.
- [ ] `npm test` in `opencode-26/Jan-phase/server` passes all `tokenCrypto.test.js` round-trip and rotation tests.
- [ ] `TOKEN_ENCRYPTION_KEY_PREVIOUS` is removed once migration is complete.
