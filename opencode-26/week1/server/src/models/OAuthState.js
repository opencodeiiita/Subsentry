import { Schema, model } from 'mongoose';

const STATE_LIFETIME_MS = 10 * 60 * 1000;

const oauthStateSchema = new Schema({
    state: { type: String, required: true, unique: true },
    userId: { type: String, required: true },
    expiresAt: {
        type: Date,
        required: true,
        default: () => new Date(Date.now() + STATE_LIFETIME_MS),
        expires: 0, // expiresAt already includes the ten-minute lifetime.
    },
});

export const OAuthState = model('OAuthState', oauthStateSchema);
