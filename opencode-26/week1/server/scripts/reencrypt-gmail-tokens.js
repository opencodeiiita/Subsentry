import 'dotenv/config';
import mongoose from 'mongoose';
import { connectDB } from '../src/config/db.js';
import { rotateStoredTokens, validateEncryptionConfig } from '../src/config/gmail.config.js';
import { GmailToken } from '../src/models/GmailToken.js';

/**
 * Re-encrypt every stored Gmail token with TOKEN_ENCRYPTION_KEY.
 * Run it during a rotation (with TOKEN_ENCRYPTION_KEY_PREVIOUS set) so you can
 * drop the previous key without waiting for every user to come back.
 *
 *   npm run tokens:reencrypt -- --dry-run   # count only, write nothing
 *   npm run tokens:reencrypt
 */
const dryRun = process.argv.includes('--dry-run');

async function main() {
    validateEncryptionConfig();
    await connectDB();

    const counts = { checked: 0, reencrypted: 0, current: 0, failed: 0 };

    for await (const gmailToken of GmailToken.find().cursor()) {
        counts.checked += 1;
        try {
            if (rotateStoredTokens(gmailToken)) {
                if (!dryRun) await gmailToken.save();
                counts.reencrypted += 1;
            } else {
                counts.current += 1;
            }
        } catch (error) {
            // Neither key decrypts it: this user has to reconnect Gmail.
            counts.failed += 1;
            console.error(`[reencrypt] ${gmailToken._id}: ${error.message}`);
        }
    }

    console.log(`[reencrypt]${dryRun ? ' (dry run)' : ''}`, counts);
    if (counts.failed > 0) process.exitCode = 1;
}

main()
    .catch((error) => {
        console.error(`[reencrypt] ${error.message}`);
        process.exitCode = 1;
    })
    .finally(() => mongoose.disconnect());
