import { AlertRule } from '../models/AlertRule.js';
import { GmailToken } from '../models/GmailToken.js';
import { IgnoredEmail } from '../models/IgnoredEmail.js';
import { NotificationLog } from '../models/NotificationLog.js';
import { OAuthState } from '../models/OAuthState.js';
import { Subscription } from '../models/Subscription.js';
import { SubscriptionCandidate } from '../models/SubscriptionCandidate.js';

const DELETE_CONFIRMATION_TOKEN = 'DELETE';

/**
 * DELETE /api/account/data
 * Permanently purges all user-scoped records for the authenticated user.
 * Requires explicit body `{ confirm: "DELETE" }`. Idempotent when account is empty.
 */
export async function deleteAccountData(req, res) {
  const userId = req.user?.id;
  if (!userId) {
    return res.status(401).json({
      success: false,
      error: {
        code: 'UNAUTHORIZED',
        message: 'Authentication required.',
      },
    });
  }

  if (req.body?.confirm !== DELETE_CONFIRMATION_TOKEN) {
    return res.status(400).json({
      success: false,
      error: {
        code: 'CONFIRMATION_REQUIRED',
        message: 'Explicit confirmation is required. Send { "confirm": "DELETE" } to permanently delete your data.',
      },
    });
  }

  const filter = { userId };

  const [
    subscriptionsRes,
    gmailTokensRes,
    candidatesRes,
    ignoredEmailsRes,
    oauthStatesRes,
    alertRulesRes,
    notificationLogsRes,
  ] = await Promise.all([
    Subscription.deleteMany(filter),
    GmailToken.deleteMany(filter),
    SubscriptionCandidate.deleteMany(filter),
    IgnoredEmail.deleteMany(filter),
    OAuthState.deleteMany(filter),
    AlertRule.deleteMany(filter),
    NotificationLog.deleteMany(filter),
  ]);

  const deleted = {
    subscriptions: subscriptionsRes.deletedCount ?? 0,
    gmailTokens: gmailTokensRes.deletedCount ?? 0,
    subscriptionCandidates: candidatesRes.deletedCount ?? 0,
    ignoredEmails: ignoredEmailsRes.deletedCount ?? 0,
    oauthStates: oauthStatesRes.deletedCount ?? 0,
    alertRules: alertRulesRes.deletedCount ?? 0,
    notificationLogs: notificationLogsRes.deletedCount ?? 0,
  };

  const totalDeleted = Object.values(deleted).reduce((sum, count) => sum + count, 0);

  return res.status(200).json({
    success: true,
    message:
      totalDeleted > 0
        ? 'Your data has been permanently deleted.'
        : 'Your data has been permanently deleted.',
    deleted,
    totalDeleted,
  });
}
