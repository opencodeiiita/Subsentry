import { Schema, model } from 'mongoose';

/**
 * Durable OAuth state store for the Gmail connect flow.
 *
 * Replaces the previous in-memory Map so state tokens survive server
 * restarts and work across multiple instances. Documents carry a TTL:
 * MongoDB removes them ~shortly after `expiresAt`, and every lookup also
 * filters on `expiresAt > now` so expired states are rejected even before
 * the TTL monitor runs.
 */
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes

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

// MongoDB TTL index: documents are deleted once expiresAt passes.
oauthStateSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const OAuthState = model('OAuthState', oauthStateSchema);
export { OAUTH_STATE_TTL_MS };
