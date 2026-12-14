# Token Encryption Key Rotation

SubSentry encrypts stored Gmail OAuth access and refresh tokens with AES-256-GCM. The key is `TOKEN_ENCRYPTION_KEY`, which must be exactly 64 hexadecimal characters (32 bytes). The server validates it when it starts and refuses to boot if it is missing, malformed, or not 32 bytes.

## How stored tokens are read and re-encrypted

- New tokens are stored as `v2:<iv>:<authTag>:<cipher>`, encrypted with `TOKEN_ENCRYPTION_KEY`.
- When a stored token is read, `decryptTokenWithRotation` in `server/src/config/gmail.config.js` tries `TOKEN_ENCRYPTION_KEY` first, then `TOKEN_ENCRYPTION_KEY_PREVIOUS` if it is set. Only one previous key is supported.
- A token encrypted with the previous key, or still in the legacy unversioned `iv:authTag:cipher` format, is re-encrypted with `TOKEN_ENCRYPTION_KEY` the next time it is used, and the `GmailToken` record is saved. This is done by `decryptStoredToken`, which the email fetcher and the connection-status check call before using a stored token.
- A record that no key can decrypt is kept, not deleted. The request fails with a 500 and the server logs a line containing `Stored token for user <id> could not be decrypted`. Restoring the missing key makes the record usable again.

Re-encryption happens on these paths only. There is no batch re-encryption, so a record whose user stays inactive never moves to the new key.

- The access token, when email is fetched while it is still valid (`/api/gmail/emails`, `/api/gmail/parse`, `/api/gmail/save`).
- The refresh token, when an expired access token is refreshed: on the same endpoints, or on `/api/gmail/status`.

## Upgrading from the derived-key fallback

Older servers did not require `TOKEN_ENCRYPTION_KEY`. When it was unset, or did not decode to 32 bytes, they encrypted tokens with `sha256(GOOGLE_CLIENT_SECRET)`, or with `sha256('default-key')` when the secret was also unset. Such a server now refuses to boot, and its stored tokens cannot be read with a new key alone. To keep them:

1. Compute the key the old server used, with the same `GOOGLE_CLIENT_SECRET` it had:
   ```bash
   GOOGLE_CLIENT_SECRET='<secret>' node -e "console.log(require('crypto').createHash('sha256').update(process.env.GOOGLE_CLIENT_SECRET || 'default-key').digest('hex'))"
   ```
2. Generate a new key (see below) and set `TOKEN_ENCRYPTION_KEY` to it.
3. Set `TOKEN_ENCRYPTION_KEY_PREVIOUS` to the key from step 1 and start the server.

Stored tokens are then re-encrypted with the new key as they are used.

If `TOKEN_ENCRYPTION_KEY` was already a 64-character hex value, skip this section: existing tokens are under the current key and move to the `v2` format as they are used.

## Zero-downtime rotation

1. **Generate a new 32-byte key**
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
2. **Stage both keys in the deployment environment**
   - Set `TOKEN_ENCRYPTION_KEY_PREVIOUS` to the key currently in use.
   - Set `TOKEN_ENCRYPTION_KEY` to the newly generated key.
3. **Roll out the server update**
   New tokens use the new key immediately. Existing tokens keep working through `TOKEN_ENCRYPTION_KEY_PREVIOUS` and are re-encrypted as described above.
4. **Give records time to move to the new key**
   The stored format does not say which key a record uses, so this cannot be read from the database. A record moves only when its user's email is fetched or their token is refreshed.
5. **Retire the previous key**
   Remove `TOKEN_ENCRYPTION_KEY_PREVIOUS` and restart the server. Any record still needing it now fails with a logged decryption error and a 500. The record is kept, so restoring the variable makes it work again.

Finish one rotation before starting the next. With a single previous key, records still encrypted under the key from two rotations ago become unreadable.

## Emergency: a key is exposed

If `TOKEN_ENCRYPTION_KEY` or `TOKEN_ENCRYPTION_KEY_PREVIOUS` is exposed:

1. Generate a fresh `TOKEN_ENCRYPTION_KEY` and deploy it without `TOKEN_ENCRYPTION_KEY_PREVIOUS`. Every existing record then fails to decrypt: requests that need it return a 500, the records are kept, and things return to normal once the user reconnects Gmail.
2. Revoke the affected Google OAuth refresh tokens and ask users to reconnect Gmail. Anyone who obtained both the key and the database can use the stored refresh tokens until they are revoked.
3. Rotate `GOOGLE_CLIENT_SECRET` and any other exposed deployment credentials.
