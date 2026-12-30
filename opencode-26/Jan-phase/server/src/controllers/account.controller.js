import mongoose from 'mongoose';
import { AlertRule } from '../models/AlertRule.js';
import { GmailToken } from '../models/GmailToken.js';
import { IgnoredEmail } from '../models/IgnoredEmail.js';
import { NotificationLog } from '../models/NotificationLog.js';
import { OAuthState } from '../models/OAuthState.js';
import { Subscription } from '../models/Subscription.js';
import { SubscriptionCandidate } from '../models/SubscriptionCandidate.js';

export const ACCOUNT_PURGE_CONFIRMATION = 'DELETE';

export const deleteAccountData = async (req, res, next) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (req.body?.confirm !== ACCOUNT_PURGE_CONFIRMATION) {
      return res.status(400).json({
        message: 'Explicit confirmation { "confirm": "DELETE" } is required.',
      });
    }

    const userPreferenceModel = mongoose.models.UserPreference;

    const [
      subscriptionsRes,
      gmailTokensRes,
      candidatesRes,
      ignoredEmailsRes,
      oauthStatesRes,
      alertRulesRes,
      notificationLogsRes,
      preferencesRes,
    ] = await Promise.all([
      Subscription.deleteMany({ userId }),
      GmailToken.deleteMany({ userId }),
      SubscriptionCandidate.deleteMany({ userId }),
      IgnoredEmail.deleteMany({ userId }),
      OAuthState.deleteMany({ userId }),
      AlertRule.deleteMany({ userId }),
      NotificationLog.deleteMany({ userId }),
      userPreferenceModel
        ? userPreferenceModel.deleteMany({ userId })
        : Promise.resolve({ deletedCount: 0 }),
    ]);

    const deleted = {
      subscriptions: subscriptionsRes?.deletedCount ?? 0,
      gmailTokens: gmailTokensRes?.deletedCount ?? 0,
      candidates: candidatesRes?.deletedCount ?? 0,
      ignoredEmails: ignoredEmailsRes?.deletedCount ?? 0,
      oauthStates: oauthStatesRes?.deletedCount ?? 0,
      alertRules: alertRulesRes?.deletedCount ?? 0,
      notificationLogs: notificationLogsRes?.deletedCount ?? 0,
      preferences: preferencesRes?.deletedCount ?? 0,
    };

    const totalDeleted = Object.values(deleted).reduce(
      (sum, count) => sum + count,
      0
    );

    return res.status(200).json({
      message: 'All account data permanently deleted.',
      deleted,
      totalDeleted,
    });
  } catch (error) {
    return next(error);
  }
};
