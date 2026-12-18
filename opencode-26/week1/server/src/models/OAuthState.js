import mongoose from 'mongoose';

const { Schema } = mongoose;

export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes

/**
 * OAuthState Model
 * Durable, single-use CSRF state tokens for Gmail OAuth callbacks.
 * Documents expire automatically via MongoDB TTL index on `expiresAt`.
 */
const oauthStateSchema = new Schema(
    {
        state: {
            type: String,
            required: true,
            unique: true,
            index: true,
        },
        userId: {
            type: String,
            required: true,
            index: true,
        },
        expiresAt: {
            type: Date,
            required: true,
            default: () => new Date(Date.now() + OAUTH_STATE_TTL_MS),
        },
    },
    { timestamps: true }
);

// TTL index: MongoDB automatically purges documents once `expiresAt` passes
oauthStateSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const OAuthState =
    mongoose.models.OAuthState || mongoose.model('OAuthState', oauthStateSchema);
