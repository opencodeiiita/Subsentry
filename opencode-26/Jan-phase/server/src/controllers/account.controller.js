import mongoose from 'mongoose';
import { Subscription } from '../models/Subscription.js';
import { GmailToken } from '../models/GmailToken.js';
import { SubscriptionCandidate } from '../models/SubscriptionCandidate.js';
import { IgnoredEmail } from '../models/IgnoredEmail.js';
import { OAuthState } from '../models/OAuthState.js';
import { AlertRule } from '../models/AlertRule.js';
import { NotificationLog } from '../models/NotificationLog.js';

const scopedCollections = {
  subscriptions: Subscription,
  gmailTokens: GmailToken,
  subscriptionCandidates: SubscriptionCandidate,
  ignoredEmails: IgnoredEmail,
  oauthStates: OAuthState,
  alertRules: AlertRule,
  notificationLogs: NotificationLog,
  // Preferences are introduced separately (#581). The collection can be absent
  // on this version of the app; a scoped delete then simply removes zero rows.
  userPreferences: {
    deleteMany: (filter) => mongoose.connection.collection('userpreferences').deleteMany(filter),
  },
};

/** Permanently delete SubSentry data, never the Clerk identity or Gmail messages. */
export async function deleteAccountData(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const userId = req.user?.id;

  // Fail closed even if a future caller invokes the handler without requireAuth.
  if (typeof userId !== 'string' || !userId.trim()) {
    return res.status(401).json({
      success: false,
      error: { code: 'UNAUTHORIZED', message: 'Authentication required.' },
    });
  }
  if (req.body?.confirm !== 'DELETE') {
    return res.status(400).json({
      success: false,
      error: { code: 'CONFIRMATION_REQUIRED', message: 'Confirm by typing DELETE.' },
    });
  }

  // Always construct the filter from the verified identity. Never accept a user
  // selector from the request body, query, or route parameters.
  const entries = Object.entries(scopedCollections);
  const results = await Promise.allSettled(
    entries.map(async ([, model]) => {
      const result = await model.deleteMany({ userId });
      if (!result.acknowledged || !Number.isInteger(result.deletedCount)) {
        throw new Error('Delete not acknowledged');
      }
      return result.deletedCount;
    }),
  );

  const deletedCounts = {};
  const failedCollections = [];
  results.forEach((result, index) => {
    const key = entries[index][0];
    if (result.status === 'fulfilled') deletedCounts[key] = result.value;
    else failedCollections.push(key);
  });

  // Standalone MongoDB is supported by this project; do not require a replica
  // set transaction. If a collection fails, report failure, not a successful
  // purge. Repeating the same confirmed request safely completes remaining work.
  if (failedCollections.length) {
    console.error('Account data purge incomplete:', failedCollections.join(', '));
    return res.status(500).json({
      success: false,
      error: {
        code: 'PURGE_INCOMPLETE',
        message: 'Some data could not be deleted. Please retry to finish deleting your data.',
      },
    });
  }
  return res.status(200).json({ success: true, deletedCounts });
}
