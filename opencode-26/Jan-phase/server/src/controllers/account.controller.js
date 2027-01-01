import { Subscription } from '../models/Subscription.js';
import { GmailToken } from '../models/GmailToken.js';
import { SubscriptionCandidate } from '../models/SubscriptionCandidate.js';
import { IgnoredEmail } from '../models/IgnoredEmail.js';
import { OAuthState } from '../models/OAuthState.js';
import { AlertRule } from '../models/AlertRule.js';
import { NotificationLog } from '../models/NotificationLog.js';

/** The literal a caller must send before any data is deleted. */
export const DELETE_CONFIRMATION = 'DELETE';

/**
 * Collections owned by a single account, in the order they are purged.
 * Derived records go first so a partial run never leaves a child row that
 * points at a parent that no longer exists.
 */
const OWNED_COLLECTIONS = [
  ['notificationLogs', NotificationLog],
  ['alertRules', AlertRule],
  ['ignoredEmails', IgnoredEmail],
  ['subscriptionCandidates', SubscriptionCandidate],
  ['oauthStates', OAuthState],
  ['gmailTokens', GmailToken],
  ['subscriptions', Subscription],
];

/**
 * DELETE /api/account/data
 * Permanently removes every record the signed-in account owns. Only documents
 * whose userId matches the authenticated user are touched, and the call is
 * idempotent: repeating it on an empty account returns 200 with zero counts.
 */
export async function purgeAccountData(req, res, next) {
  try {
    const confirmation = req.body?.confirm;
    if (confirmation !== DELETE_CONFIRMATION) {
      return res.status(400).json({
        error: {
          code: 'CONFIRMATION_REQUIRED',
          message: `Send { "confirm": "${DELETE_CONFIRMATION}" } to delete all account data.`,
        },
      });
    }

    const userId = req.user.id;
    const deleted = {};
    let total = 0;

    for (const [key, model] of OWNED_COLLECTIONS) {
      const result = await model.deleteMany({ userId });
      const count = result?.deletedCount ?? 0;
      deleted[key] = count;
      total += count;
    }

    return res.status(200).json({
      deleted,
      totalDeleted: total,
      message: total === 0
        ? 'No account data was left to delete.'
        : 'All account data has been permanently deleted.',
    });
  } catch (error) {
    return next(error);
  }
}

export default { purgeAccountData };
