# Rotate Gmail token encryption keys without downtime

Each server writes with TOKEN_ENCRYPTION_KEY and can read with that key or
TOKEN_ENCRYPTION_KEY_PREVIOUS. Both use 32 random bytes encoded as exactly
64 hexadecimal characters. Leave the previous value blank outside rotation.
Generate a fresh key in a secure environment with

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Store the result in the deployment secret manager. Never commit it, print it
in deployment logs, or include it in a PR. Startup validates the format before
connecting to MongoDB. A valid format alone cannot prove the key is correct.

## Rolling deployment

1. Back up the database and retain the existing key A securely. Verify A
   decrypts both fields of a known record in a controlled environment.
   If the old installation used an implicit key, recover the exact effective
   key from trusted deployment records first. If unavailable, affected users
   must reconnect Gmail. A fresh key cannot recover their existing tokens.
2. Deploy the rotation-aware release to **all** instances with A current
   and the new key B in the previous slot. Wait until every reader can
   handle both keys before any instance writes with B.
3. Roll out B current and A previous. During overlap, either generation may
   rewrite a record. Finish draining all A writers before measuring progress.
   Check Gmail status, email fetching and refresh with a test account.
   Monitor authentication failures without logging tokens or keys.
4. Keep A available while older records remain. On a status check or email
   fetch, the server reads the legacy `iv:tag:cipher` fields and rewrites
   only those authenticated with A. Dormant records will not migrate on
   their own. For a bounded rollout, run a controlled maintenance job calling
   `GmailToken.findForUse(userId)` for each record with B current and A previous.
5. In a separate read-only verification process with **only B** configured,
   scan every record and call `decryptToken` on both accessToken and
   refreshToken. Count failures without logging plaintext. If any fail,
   retain A and investigate. Once all pass, remove the previous key from
   running instances. Retain recovery keys for backups under the backup
   retention policy. Complete this rotation before beginning another.

## Rollback

While both keys are available, roll back to A current and B previous using
the rotation-aware release. Repeat the migration and verification with A
as the target. Do not deploy an A-only reader while any B ciphertext remains.
