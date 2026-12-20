import mongoose, { Schema, model } from 'mongoose';

export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

const oauthStateSchema = new Schema(
    {
        state: {
            type: String,
            required: true,
            unique: true,
            index: true,
            trim: true,
        },
        userId: {
            type: String,
            required: true,
            index: true,
            trim: true,
        },
        expiresAt: {
            type: Date,
            required: true,
            default: () => new Date(Date.now() + OAUTH_STATE_TTL_MS),
        },
    },
    { timestamps: true }
);

// MongoDB TTL index automatically removes expired state documents once expiresAt passes
oauthStateSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const OAuthState =
    mongoose.models.OAuthState || model('OAuthState', oauthStateSchema);
