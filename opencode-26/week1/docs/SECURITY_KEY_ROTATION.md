# Gmail token key rotation

SubSentry encrypts each access and refresh token with AES-256-GCM. The stored
format stays `iv:tag:ciphertext`. The server validates keys before connecting
to MongoDB or accepting traffic. Restart each instance after changing secrets.

## Prepare

1. Back up MongoDB and verify that the current key (A) can decrypt existing
   records. Keep backup keys in a restricted secret manager for the lifetime
   of their backups. Never put keys or plaintext tokens in source control,
   tickets or logs.
2. Generate an independent key (B) in a private shell and store it securely.
   Each key must contain exactly 64 hexadecimal characters, without whitespace.

   ```sh
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```

3. If a deployment previously used a derived fallback, recover the exact
   historical 32-byte key through an approved offline recovery process.
   Supply it explicitly during migration. An OAuth client secret is not an
   encryption key. If the old key is unavailable, affected users must reconnect
   Gmail. Revoke and replace any tokens known to have been exposed.
4. Run `node --test tests/tokenCrypto.test.js` from the server directory.
   Validate a Gmail connection and refresh in staging before production.

## Roll out without downtime

Keep at least one healthy replica serving traffic throughout. Roll one replica
at a time, waiting for startup, a successful health check and a Gmail read
before continuing. Include any workers that access these records.

| Phase | TOKEN_ENCRYPTION_KEY | TOKEN_ENCRYPTION_KEY_PREVIOUS |
| --- | --- | --- |
| Deploy rotation support to every replica | A | unset |
| Prepare every replica to read B | A | B |
| Switch writers to B | B | A |
| After verification | B | unset |

**Finish each phase across the fleet before starting the next.** During the
writer switch, old and new replicas can read each other's writes. Old replicas
can still rewrite a token under A, so wait until all writers use B before
checking migration progress. Never introduce a third key during this window.

## Migrate and verify

On a Gmail token lookup, the server tries the current key first and the
previous key only if needed. It re-encrypts only fields that used the previous
key. A single conditional update checks both original values to avoid
overwriting a concurrent refresh. A later lookup retries skipped records.

Dormant accounts will not migrate on their own. After all writers use B, run
the following from the server directory in a restricted maintenance session
with the same MongoDB connection and keys as the server. The first pass
triggers the usual lookup for every record. The second pass checks both
fields with B alone in this process. It prints counts only. Schedule the
scan during low traffic and monitor database load.

```js
// Run with node --input-type=module, with this block on standard input.
import 'dotenv/config';
import mongoose from 'mongoose';
import { validateEncryptionKeys, rotateGmailTokens, decryptToken } from './src/config/gmail.config.js';

validateEncryptionKeys();
if (!process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS) throw new Error('Missing migration key');
mongoose.plugin(rotateGmailTokens);
const { GmailToken } = await import('./src/models/GmailToken.js');
await mongoose.connect(process.env.MONGO_URI);
try {
    for await (const row of GmailToken.find().select('_id').lean().cursor()) {
        await GmailToken.findById(row._id);
    }
    delete process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
    let checked = 0, failed = 0;
    for await (const row of GmailToken.find().lean().cursor()) {
        checked++;
        try {
            decryptToken(row.accessToken);
            decryptToken(row.refreshToken);
        } catch {
            failed++;
        }
    }
    console.log({ checked, failed });
    if (failed) process.exitCode = 1;
} finally {
    await mongoose.disconnect();
}
```

Confirm the count matches the expected population. If the scan fails, keep
both keys, investigate failures and repeat. Only remove A from the running
fleet after a complete scan with zero failures. Verify Gmail reads and
refreshes again after removal.

## Rollback

Pause the rollout if reads or refreshes fail. Keep both keys available.
If B has already been used, roll back to A as current with B as previous
on rotation-aware replicas. Repeat migration and verification with the roles
reversed before retiring B. Do not roll back to a single-key binary while
records can still require both keys.
