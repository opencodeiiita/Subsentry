import { AlertRule } from '../models/AlertRule.js';
import { GmailToken } from '../models/GmailToken.js';
import { IgnoredEmail } from '../models/IgnoredEmail.js';
import { NotificationLog } from '../models/NotificationLog.js';
import { OAuthState } from '../models/OAuthState.js';
import { Subscription } from '../models/Subscription.js';
import { SubscriptionCandidate } from '../models/SubscriptionCandidate.js';

const collections = {
  oauthStates: OAuthState,
  gmailTokens: GmailToken,
  alertRules: AlertRule,
  notificationLogs: NotificationLog,
  subscriptionCandidates: SubscriptionCandidate,
  ignoredEmails: IgnoredEmail,
  subscriptions: Subscription,
};

export async function deleteAccountData(req, res) {
  const userId = req.user?.id;
  if (!userId) {
    return res.status(401).json({
      success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required.' },
    });
  }
  if (req.body?.confirm !== 'DELETE') {
    return res.status(400).json({
      success: false, error: { code: 'INVALID_CONFIRMATION', message: 'Type DELETE to confirm.' },
    });
  }

  const deleted = {};
  for (const [name, model] of Object.entries(collections)) {
    const result = await model.deleteMany({ userId });
    deleted[name] = result.deletedCount;
  }
  return res.json({ success: true, deleted });
}
