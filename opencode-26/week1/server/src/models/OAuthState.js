import { Schema, model } from 'mongoose';

const oauthStateSchema = new Schema({
  state: { type: String, required: true, unique: true },
  userId: { type: String, required: true },
  expiresAt: { type: Date, required: true, expires: 0 },
});

export const OAuthState = model('OAuthState', oauthStateSchema);
