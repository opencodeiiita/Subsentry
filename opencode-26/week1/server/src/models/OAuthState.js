import { Schema, model } from 'mongoose';

export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

/**
 * OAuthState Model
 * Persists single-use Gmail OAuth CSRF state tokens across restarts and expires them via MongoDB TTL.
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

// Remove expired state tokens automatically via MongoDB TTL monitor.
oauthStateSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const OAuthState = model('OAuthState', oauthStateSchema);
