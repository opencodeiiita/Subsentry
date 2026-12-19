import { Schema, model } from 'mongoose';

export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

const oauthStateSchema = new Schema({
    state: {
        type: String,
        required: true,
        unique: true,
    },
    userId: {
        type: String,
        required: true,
    },
    expiresAt: {
        type: Date,
        required: true,
        default: () => new Date(Date.now() + OAUTH_STATE_TTL_MS),
    },
});

oauthStateSchema.index(
    { expiresAt: 1 },
    { expireAfterSeconds: 0 }
);

export const OAuthState = model('OAuthState', oauthStateSchema);