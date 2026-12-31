import mongoose from 'mongoose';
import { AlertRule } from '../models/AlertRule.js';
import { GmailToken } from '../models/GmailToken.js';
import { IgnoredEmail } from '../models/IgnoredEmail.js';
import { NotificationLog } from '../models/NotificationLog.js';
import { OAuthState } from '../models/OAuthState.js';
import { Subscription } from '../models/Subscription.js';
import { SubscriptionCandidate } from '../models/SubscriptionCandidate.js';

const REQUIRED_CONFIRMATION = 'DELETE';

function isValidDeleteConfirmation(body) {
  return (
    body !== null &&
    typeof body === 'object' &&
    !Array.isArray(body) &&
    body.confirm === REQUIRED_CONFIRMATION
  );
}

/**
 * Permanently delete all server-side records scoped to the authenticated user.
 * Requires `{ confirm: "DELETE" }` and ignores any client-supplied userId.
 */
export async function deleteAccountData(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  const userId = req.user?.id || req.auth?.userId;
  if (!userId) {
    return res.status(401).json({
      success: false,
      error: {
        code: 'UNAUTHORIZED',
        message: 'Authentication required.',
      },
    });
  }

  if (!isValidDeleteConfirmation(req.body)) {
    return res.status(400).json({
      success: false,
      error: {
        code: 'CONFIRMATION_REQUIRED',
        message: 'Confirmation payload must include { "confirm": "DELETE" }.',
      },
    });
  }

  const filter = { userId };
  const userPreferenceModel = mongoose.models.UserPreference;

  const [
    subscriptionsRes,
    gmailTokensRes,
    candidatesRes,
    ignoredEmailsRes,
    oauthStatesRes,
    alertRulesRes,
    notificationLogsRes,
    userPreferencesRes,
  ] = await Promise.all([
    Subscription.deleteMany(filter),
    GmailToken.deleteMany(filter),
    SubscriptionCandidate.deleteMany(filter),
    IgnoredEmail.deleteMany(filter),
    OAuthState.deleteMany(filter),
    AlertRule.deleteMany(filter),
    NotificationLog.deleteMany(filter),
    userPreferenceModel ? userPreferenceModel.deleteMany(filter) : Promise.resolve({ deletedCount: 0 }),
  ]);

  const deleted = {
    subscriptions: subscriptionsRes?.deletedCount ?? 0,
    gmailTokens: gmailTokensRes?.deletedCount ?? 0,
    subscriptionCandidates: candidatesRes?.deletedCount ?? 0,
    ignoredEmails: ignoredEmailsRes?.deletedCount ?? 0,
    oauthStates: oauthStatesRes?.deletedCount ?? 0,
    alertRules: alertRulesRes?.deletedCount ?? 0,
    notificationLogs: notificationLogsRes?.deletedCount ?? 0,
    userPreferences: userPreferencesRes?.deletedCount ?? 0,
  };
  deleted.total = Object.values(deleted).reduce((sum, count) => sum + count, 0);

  return res.status(200).json({
    success: true,
    message: 'All account data deleted.',
    deleted,
  });
}
