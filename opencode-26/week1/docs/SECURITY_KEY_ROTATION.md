# Token Encryption Key and Rotation

SubSentry stores each user's Gmail OAuth `accessToken` and `refreshToken` in the
`GmailToken` collection, encrypted with **AES-256-GCM**. This page explains the key
rules and how to replace the key without downtime and without forcing users to
reconnect Gmail.

## The key

| Variable | Required | Purpose |
|---|---|---|
| `TOKEN_ENCRYPTION_KEY` | **Yes** | Encrypts every new token and is tried first when decrypting. |
| `TOKEN_ENCRYPTION_KEY_PREVIOUS` | No | Old key, set only during a rotation. Used to decrypt tokens that have not been migrated yet. Never used to encrypt. |

Both must be **exactly 64 hexadecimal characters** (32 random bytes). Generate a key with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

The server **refuses to start** if `TOKEN_ENCRYPTION_KEY` is missing, contains a
non-hex character, or has the wrong length. The same applies to
`TOKEN_ENCRYPTION_KEY_PREVIOUS` when it is set. There is no fallback key: older
versions hashed `GOOGLE_CLIENT_SECRET` or the literal `'default-key'`, which meant
anyone with the source code could decrypt tokens on a misconfigured server.

Never commit either key. Keep them in `.env` locally and in your host's secret
manager in production.

## Stored format

```
v2:<iv>:<authTag>:<ciphertext>     current format (all hex)
<iv>:<authTag>:<ciphertext>        legacy format, written before this change
```

Decryption tries `TOKEN_ENCRYPTION_KEY` first, then `TOKEN_ENCRYPTION_KEY_PREVIOUS`.
GCM's authentication tag makes a wrong key fail clearly instead of returning
garbage, so no key id needs to be stored.

A token is **re-encrypted lazily** with the current key and `v2` format the next
time it is used (`getValidAccessToken` in `server/src/services/emailFetcher.js`)
if it was:

- decrypted with the previous key, or
- still in the legacy format.

## Zero-downtime rotation

1. **Generate** a new key with the command above.
2. **Deploy with both keys:**
   ```env
   TOKEN_ENCRYPTION_KEY=<new key>
   TOKEN_ENCRYPTION_KEY_PREVIOUS=<old key>
   ```
   New tokens are written with the new key. Existing tokens still decrypt with
   the old key and are re-encrypted the next time each user's Gmail is used.
   Nobody has to reconnect.
3. **Wait for the migration.** Active users migrate on their next Gmail sync.
   Check what is left with the MongoDB shell. Tokens still in the legacy format do
   not start with `v2:`:
   ```js
   db.gmailtokens.countDocuments({ accessToken: { $not: /^v2:/ } })
   ```
   This count does not show `v2` tokens that are still encrypted with the old key.
   For a complete migration, run a one-off script that loads each `GmailToken`,
   calls `reEncryptStoredTokens(doc)` from `src/config/gmail.config.js`, and saves
   the document if it returns `true`.
4. **Remove the old key.** Delete `TOKEN_ENCRYPTION_KEY_PREVIOUS` and redeploy.
   Any token that was never migrated can no longer be decrypted. That user is
   asked to reconnect Gmail, and their stored token is deleted.

## If a key is leaked

Rotate right away using the steps above, but skip the waiting period in step 3:
run the one-off migration script immediately, then remove the leaked key. Also
revoke the Google OAuth client secret if it may have been exposed with it.
Tokens readable with the leaked key should be treated as compromised. Asking
users to reconnect Gmail (deleting their `GmailToken` documents) is the safest
option.
