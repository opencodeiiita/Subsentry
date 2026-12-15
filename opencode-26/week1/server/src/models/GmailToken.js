import { Schema, model } from 'mongoose';
import { encryptToken, readToken, InvalidTokenError } from '../config/gmail.config.js';

/**
 * GmailToken Model
 * Stores encrypted OAuth tokens for Gmail integration
 * Tokens are encrypted at rest for security
 */
const gmailTokenSchema = new Schema(
    {
        userId: {
            type: String,
            required: true,
            unique: true,
            index: true,
        },
        email: {
            type: String,
            required: true,
        },
        accessToken: {
            type: String,
            required: true,
        },
        refreshToken: {
            type: String,
            required: true,
        },
        expiresAt: {
            type: Date,
            required: true,
        },
        connectedAt: {
            type: Date,
            default: Date.now,
        },
    },
    { timestamps: true }
);

export class GmailReconnectError extends Error {
    constructor() {
        super('Stored Gmail token is invalid. Please reconnect Gmail.');
    }
}

// Only remove the exact credentials that failed, never a newer login.
gmailTokenSchema.methods.invalidateCredentials = async function () {
    const { _id, accessToken, refreshToken } = this;
    await this.constructor.deleteOne({ _id, accessToken, refreshToken });
    throw new GmailReconnectError();
};

// Backfills must report unreadable records without deleting them.
gmailTokenSchema.statics.findForUse = async function (userId, { invalidate = false } = {}) {
    let record = await this.findOne({ userId });
    if (!process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS) return record;

    // Retry one lost update, then defer migration to the next use under contention.
    for (let attempt = 0; record && attempt < 2; attempt++) {
        const { _id, accessToken, refreshToken } = record;
        const changes = {};
        try {
            for (const field of ['accessToken', 'refreshToken']) {
                const { value, needsRotation } = readToken(record[field]);
                if (needsRotation) changes[field] = encryptToken(value);
            }
        } catch (error) {
            if (invalidate && error instanceof InvalidTokenError) {
                return record.invalidateCredentials();
            }
            throw error;
        }
        if (!Object.keys(changes).length) return record;

        const updated = await this.findOneAndUpdate(
            { _id, accessToken, refreshToken },
            { $set: changes },
            { new: true }
        );
        if (updated) return updated;
        record = await this.findOne({ userId });
    }
    return record;
};

export const GmailToken = model('GmailToken', gmailTokenSchema);
