import mongoose from 'mongoose';

const { Schema, model } = mongoose;

export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

/**
 * OAuthState Model
 * Persists single-use OAuth CSRF state tokens in MongoDB with automatic
 * 10-minute expiration via a TTL index on `expiresAt`.
 */
const oauthStateSchema = new Schema(
    {
        state: {
            type: String,
            required: true,
            unique: true,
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

// MongoDB automatically removes documents once `expiresAt` passes.
oauthStateSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const OAuthState = mongoose.models.OAuthState || model('OAuthState', oauthStateSchema);
