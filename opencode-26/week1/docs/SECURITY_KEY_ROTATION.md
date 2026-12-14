# Token Encryption Key Rotation

SubSentry stores Gmail OAuth tokens encrypted at rest with AES-256-GCM. This document covers the key setup and how to rotate the key without downtime or forcing users to reconnect Gmail.

## The key

| Variable | Required | Format |
|----------|----------|--------|
| `TOKEN_ENCRYPTION_KEY` | Yes | 64 hex characters (32 bytes) |
| `TOKEN_ENCRYPTION_KEY_PREVIOUS` | Only during a rotation | 64 hex characters, different from the current key |

Generate a key:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

The server **refuses to start** if `TOKEN_ENCRYPTION_KEY` is missing, is not exactly 64 characters, or contains any non-hex character. There is no fallback key: the old behaviour of deriving a key from `GOOGLE_CLIENT_SECRET` or `'default-key'` has been removed.

## Ciphertext format

New tokens are stored as:

```
v2:<iv hex>:<auth tag hex>:<ciphertext hex>
```

Tokens written before this change use the legacy format `<iv>:<auth tag>:<ciphertext>`. Both formats are still read. Legacy tokens are rewritten in the `v2` format the next time they are used.

## Rotating the key (zero downtime)

1. **Generate a new key** with the command above.
2. **Deploy with both keys:**
   ```env
   TOKEN_ENCRYPTION_KEY=<new key>
   TOKEN_ENCRYPTION_KEY_PREVIOUS=<old key>
   ```
   - New tokens are encrypted with the new key.
   - Existing tokens are decrypted with the new key first and fall back to the previous key.
   - Whenever a user's Gmail token is used (fetching emails, refreshing), any token still on the old key or the legacy format is re-encrypted with the new key and saved. No migration script is needed.
3. **Wait for tokens to migrate.** Active users migrate on their next Gmail fetch. Optionally check how many records are left on the old format:
   ```js
   db.gmailtokens.countDocuments({ accessToken: { $not: /^v2:/ } })
   ```
   Records already in `v2` format may still be on the old key until they are used, so keep the previous key for at least one full refresh cycle of your active users.
4. **Remove the previous key** by unsetting `TOKEN_ENCRYPTION_KEY_PREVIOUS` and redeploying.
   - Any token still encrypted only with the old key now fails to decrypt. The existing error handling deletes that record and asks the user to reconnect Gmail, so the impact is limited to users who stayed inactive through the whole rotation window.

## If a key leaks

Rotate immediately as above, but shorten step 3. A leaked previous key can still decrypt tokens that have not migrated yet, so consider also asking users to reconnect Gmail, which issues fresh Google tokens.

## Rules

- Never commit real keys. `envExample` contains placeholders only.
- Never reuse the current key as `TOKEN_ENCRYPTION_KEY_PREVIOUS`; startup validation rejects it.
- Keep keys in your hosting provider's secret manager, not in the repository or CI logs.
