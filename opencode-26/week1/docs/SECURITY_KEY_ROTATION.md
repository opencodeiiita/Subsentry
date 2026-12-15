# Gmail token key rotation

Generate independent 32-byte keys using the command in server/envExample. Store keys in a secret manager. Never log tokens, keys or database snapshots.

1. Confirm the existing key A can decrypt a representative record. If a deployment relied on an implicit key, recover the effective key securely before deploying or arrange reconnection. Back up the database and retain its matching key separately.
2. Deploy the dual-reader code everywhere with TOKEN_ENCRYPTION_KEY=A and no previous key. Verify startup and Gmail connectivity.
3. Stage B as TOKEN_ENCRYPTION_KEY_PREVIOUS on every instance while keeping A current. Wait for all instances to accept both keys before changing writers.
4. Roll out B as current and A as previous. During the mixed rollout either generation can read both keys. Finish promptly as old instances can still write A. Roll back only to a dual-reader configuration.
5. Reads through the status and email services rewrap old fields using B. A conditional update skips stale records. Retry concurrent changes. After all writers switch, sweep dormant records in batches using rotateStoredTokens, then verify every field with B alone in a read-only pass. Investigate failures before continuing.
6. Remove A from the running environment only after verification. Retain secure offline access for backups until they expire. Never start another rotation while records still depend on A.

The stored format remains iv:tag:ciphertext. No schema change is required.
