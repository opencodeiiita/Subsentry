import { Schema, model } from 'mongoose';

const oauthStateSchema = new Schema({
    state: {
        type: String,
        required: true,
        unique: true
    },
    userId:{
	type: String,
	required: true
    },
    expiresAt: {
        type: Date,
        required: true,
	default: () => new Date(Date.now() + 10 * 60 * 1000)
    }
});

oauthStateSchema.index(
    { expiresAt: 1 },
    { expireAfterSeconds: 0 }
);

export const OAuthState = model('OAuthState', oauthStateSchema);