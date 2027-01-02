import mongoose from 'mongoose';
import { AlertRule } from '../models/AlertRule.js';
import { GmailToken } from '../models/GmailToken.js';
import { IgnoredEmail } from '../models/IgnoredEmail.js';
import { NotificationLog } from '../models/NotificationLog.js';
import { OAuthState } from '../models/OAuthState.js';
import { Subscription } from '../models/Subscription.js';
import { SubscriptionCandidate } from '../models/SubscriptionCandidate.js';

export const ACCOUNT_DELETE_CONFIRMATION = 'DELETE';

const USER_SCOPED_MODELS = [
  ['subscriptions', Subscription],
  ['gmailTokens', GmailToken],
  ['subscriptionCandidates', SubscriptionCandidate],
  ['ignoredEmails', IgnoredEmail],
  ['oauthStates', OAuthState],
  ['alertRules', AlertRule],
  ['notificationLogs', NotificationLog],
];

/**
 * Permanently delete all SubSentry data belonging to the authenticated user.
 * DELETE /api/account/data
 */
export const deleteAccountData = async (req, res, next) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({
        message: 'Explicit confirmation required. Send { "confirm": "DELETE" }.',
      });
    }

    if (req.body.confirm !== ACCOUNT_DELETE_CONFIRMATION) {
      return res.status(400).json({
        message: 'Explicit confirmation required. Send { "confirm": "DELETE" }.',
      });
    }

    const targets = [...USER_SCOPED_MODELS];
    if (mongoose.models.UserPreference) {
      targets.push(['userPreferences', mongoose.models.UserPreference]);
    }

    const results = await Promise.all(
      targets.map(async ([key, Model]) => {
        const result = await Model.deleteMany({ userId });
        return [key, result?.deletedCount ?? 0];
      })
    );

    const deleted = Object.fromEntries(results);
    const totalDeleted = results.reduce((sum, [, count]) => sum + count, 0);

    return res.status(200).json({
      message: 'Account data permanently deleted',
      deleted,
      totalDeleted,
    });
  } catch (error) {
    return next(error);
  }
};
