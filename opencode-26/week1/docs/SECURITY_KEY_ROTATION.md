# Token Encryption & Zero-Downtime Key Rotation Plan (`#402`)

SubSentry encrypts stored Gmail OAuth `accessToken` and `refreshToken` credentials at rest using **AES-256-GCM** (`src/config/gmail.config.js`).

## 1. Strict Startup Enforcement

- `TOKEN_ENCRYPTION_KEY` is **mandatory** and must be an exact **64-character hexadecimal string** (`32` bytes).
- Insecure fallbacks (`GOOGLE_CLIENT_SECRET` derivation and literal `'default-key'`) have been completely removed.
- Non-hex strings of length 64 (e.g., containing `g-z` or whitespace) are rejected by strict `/^[0-9a-fA-F]{64}$/` validation rather than silently truncating `Buffer.from(..., 'hex')`.
- `startServer()` runs `validateStartupConfig()` (`validateEncryptionConfig()`) **before** connecting to MongoDB or binding HTTP ports, failing fast on invalid or missing keys.

## 2. Versioned Ciphertext Format

- New ciphertexts are written with a version prefix:
  `v2:<iv_hex_32>:<authTag_hex_32>:<ciphertext_hex>`
- Legacy 3-part tokens stored without a version prefix (`<iv_hex_32>:<authTag_hex_32>:<ciphertext_hex>`) remain readable during migration and trigger `needsReencryption = true`.

## 3. Zero-Downtime Rotation Procedure

1. **Generate a fresh 256-bit key:**
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
   *(Or `openssl rand -hex 32`.)*
2. **Deploy dual-key environment configuration:**
   - Set `TOKEN_ENCRYPTION_KEY` to the **new** 64-char hex key.
   - Set `TOKEN_ENCRYPTION_KEY_PREVIOUS` to the **old** 64-char hex key.
3. **Automatic lazy re-encryption in production:**
   - All newly encrypted tokens immediately use `v2:` + `TOKEN_ENCRYPTION_KEY`.
   - Whenever `emailFetcher` (`getValidAccessToken`) or `gmail.controller.js` (`getStatus`) reads a `GmailToken` document still encrypted in legacy 3-part format or under `TOKEN_ENCRYPTION_KEY_PREVIOUS`, `rotateStoredTokensIfNeeded()` transparently re-encrypts both `accessToken` and `refreshToken` under the active `TOKEN_ENCRYPTION_KEY` (`v2:...`) and persists the updated document.
4. **Optional proactive batch migration:**
   - Iterate `GmailToken.find({})` in a maintenance script calling `rotateStoredTokensIfNeeded(doc)` so dormant accounts migrate immediately without waiting for user traffic.
5. **Retire old key:**
   - Once all stored `GmailToken` documents have migrated to `v2:` under the active key (verify in DB / zero rotation writes), unset `TOKEN_ENCRYPTION_KEY_PREVIOUS` and redeploy.
