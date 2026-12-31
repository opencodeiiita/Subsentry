import mongoose from 'mongoose';
import { AlertRule } from '../models/AlertRule.js';
import { GmailToken } from '../models/GmailToken.js';
import { IgnoredEmail } from '../models/IgnoredEmail.js';
import { NotificationLog } from '../models/NotificationLog.js';
import { OAuthState } from '../models/OAuthState.js';
import { Subscription } from '../models/Subscription.js';
import { SubscriptionCandidate } from '../models/SubscriptionCandidate.js';

const CONFIRM_PHRASE = 'DELETE';

const USER_SCOPED_MODELS = [
  ['subscriptions', Subscription],
  ['gmailTokens', GmailToken],
  ['subscriptionCandidates', SubscriptionCandidate],
  ['ignoredEmails', IgnoredEmail],
  ['oauthStates', OAuthState],
  ['alertRules', AlertRule],
  ['notificationLogs', NotificationLog],
];

function hasValidConfirmation(body) {
  return (
    body !== null &&
    typeof body === 'object' &&
    !Array.isArray(body) &&
    body.confirm === CONFIRM_PHRASE
  );
}

/**
 * Permanently delete all SubSentry records belonging to the authenticated user.
 * DELETE /api/account/data
 */
export const purgeAccountData = async (req, res, next) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required.',
        error: {
          code: 'UNAUTHORIZED',
          message: 'Authentication required.',
        },
      });
    }

    if (!hasValidConfirmation(req.body)) {
      return res.status(400).json({
        success: false,
        message: `Confirmation payload { confirm: "${CONFIRM_PHRASE}" } is required.`,
        error: {
          code: 'CONFIRMATION_REQUIRED',
          message: `Confirmation payload { confirm: "${CONFIRM_PHRASE}" } is required.`,
        },
      });
    }

    const targets = [...USER_SCOPED_MODELS];
    if (mongoose.models.UserPreference) {
      targets.push(['preferences', mongoose.models.UserPreference]);
    }

    const counts = await Promise.all(
      targets.map(async ([key, Model]) => {
        const result = await Model.deleteMany({ userId });
        return [key, result?.deletedCount ?? 0];
      })
    );

    const deleted = Object.fromEntries(counts);
    const totalDeleted = Object.values(deleted).reduce((sum, count) => sum + count, 0);

    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      success: true,
      message: 'All account data permanently deleted.',
      deleted,
      totalDeleted,
    });
  } catch (error) {
    return next(error);
  }
};
