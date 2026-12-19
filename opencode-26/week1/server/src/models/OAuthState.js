import { Schema, model } from 'mongoose';

// generateState() encodes 32 random bytes as lowercase hex.
export const stateFormat = /^[a-f0-9]{64}$/;

const oauthStateSchema = new Schema({
  state: { type: String, required: true, unique: true, match: stateFormat },
  userId: { type: String, required: true },
  expiresAt: { type: Date, required: true, expires: 0 },
});

export const OAuthState = model('OAuthState', oauthStateSchema);
