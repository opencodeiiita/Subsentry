import { createOAuth2Client, decryptToken, googleRequests } from '../config/gmail.config.js';
import { AlertRule } from '../models/AlertRule.js';
import { GmailToken } from '../models/GmailToken.js';
import { IgnoredEmail } from '../models/IgnoredEmail.js';
import { NotificationLog } from '../models/NotificationLog.js';
import { OAuthState } from '../models/OAuthState.js';
import { Subscription } from '../models/Subscription.js';
import { SubscriptionCandidate } from '../models/SubscriptionCandidate.js';

export const CONFIRM_PHRASE = 'DELETE';

// Order matters. Pending OAuth states and the Gmail token go first so that nothing new can be
// imported meanwhile, and subscriptions go before the logs that renewal alerts write for them.
const USER_COLLECTIONS = [
  ['oauthStates', OAuthState],
  ['gmailTokens', GmailToken],
  ['candidates', SubscriptionCandidate],
  ['ignoredEmails', IgnoredEmail],
  ['alertRules', AlertRule],
  ['subscriptions', Subscription],
  ['notificationLogs', NotificationLog],
];

/**
 * Ask Google to withdraw the access the user granted. Best effort: an unreachable Google or a
 * token that can no longer be read must not stop the user from deleting their data.
 * Returns true or false for a connected account, and null when there was none.
 */
async function revokeGmailAccess(userId) {
  const record = await GmailToken.findOne({ userId }).lean();
  if (!record) return null;

  let timer;
  try {
    const token = decryptToken(record.refreshToken);
    const timeout = new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('timed out')), googleRequests.timeoutMs);
    });
    await Promise.race([createOAuth2Client().revokeToken(token), timeout]);
    return true;
  } catch (error) {
    // Only the reason is logged, never the token.
    console.warn('[account] Gmail access was not revoked:', error?.message);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Permanently delete everything stored for the signed-in user.
 * DELETE /api/account/data  { "confirm": "DELETE" }
 * Safe to repeat: if a request fails part way, sending it again removes what is left.
 */
export const deleteAccountData = async (req, res) => {
  if (req.body?.confirm !== CONFIRM_PHRASE) {
    return res.status(400).json({
      error: {
        code: 'CONFIRMATION_REQUIRED',
        message: `Send { "confirm": "${CONFIRM_PHRASE}" } to delete your data.`,
      },
    });
  }

  // The filter is always this one id, taken from the verified token and never from the request.
  const userId = req.user.id;
  const gmailAccessRevoked = await revokeGmailAccess(userId);

  const deleted = {};
  for (const [name, Model] of USER_COLLECTIONS) {
    const { deletedCount } = await Model.deleteMany({ userId });
    deleted[name] = deletedCount;
  }

  return res.json({ success: true, deleted, gmailAccessRevoked });
};
