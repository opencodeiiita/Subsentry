import { Schema, model } from 'mongoose';

export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

/**
 * OAuthState Model
 * Stores short-lived CSRF state tokens for Gmail OAuth callbacks.
 * Backed by a MongoDB TTL index on `expiresAt` so expired tokens are purged automatically.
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
        },
    },
    { timestamps: true }
);

// Automatically remove expired state documents once `expiresAt` is reached.
oauthStateSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const OAuthState = model('OAuthState', oauthStateSchema);
