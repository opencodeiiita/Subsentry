import { Schema, model } from 'mongoose';

// How long a user has to finish Google's consent screen.
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

// The only shape generateState() produces: 32 random bytes as hex.
export const OAUTH_STATE_PATTERN = /^[a-f0-9]{64}$/;

/**
 * OAuthState Model
 * One document per Gmail OAuth flow in progress. Keeping the CSRF state in MongoDB
 * instead of process memory lets the callback succeed after a restart or on another
 * server instance. The callback deletes the document as it reads it, so each state
 * works once.
 */
const oauthStateSchema = new Schema({
    state: {
        type: String,
        required: true,
        unique: true,
        match: OAUTH_STATE_PATTERN,
    },
    userId: {
        type: String,
        required: true,
    },
    expiresAt: {
        type: Date,
        required: true,
    },
});

// MongoDB removes each document once its expiresAt has passed. Its TTL monitor only
// runs about once a minute, so lookups still check expiresAt themselves.
oauthStateSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const OAuthState = model('OAuthState', oauthStateSchema);
