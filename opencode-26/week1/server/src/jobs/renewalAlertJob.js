import mongoose from 'mongoose';
import dotenv from 'dotenv';
import { pathToFileURL } from 'url';
import { AlertRule } from '../models/AlertRule.js';
import { Subscription } from '../models/Subscription.js';
import { SUBSCRIPTION_STATUS } from '../constants/subscription.constants.js';
import {
  dispatchNotification,
  getEmailTransport,
  normalizeRenewalDate,
} from '../services/notificationDispatcher.js';

dotenv.config();

/**
 * Evaluates all enabled AlertRules and dispatches due renewal notifications
 * (email and/or in-app). Safe to run repeatedly on the same day thanks to the
 * unique compound index on NotificationLog.
 */
export async function runRenewalAlertJob({
  now = new Date(),
  maxAttempts = 3,
  emailTransport = getEmailTransport(),
  resolveRecipientEmail = async () => null,
} = {}) {
  const summary = {
    rulesEvaluated: 0,
    subscriptionsMatched: 0,
    sent: 0,
    skipped: 0,
    failed: 0,
    errors: [],
  };

  const rules = await AlertRule.find({ enabled: true }).lean();
  summary.rulesEvaluated = rules.length;

  const startOfToday = normalizeRenewalDate(now);

  for (const rule of rules) {
    try {
      const windowEnd = new Date(startOfToday);
      windowEnd.setUTCDate(windowEnd.getUTCDate() + (rule.daysBefore || 3));
      windowEnd.setUTCHours(23, 59, 59, 999);

      const channels =
        Array.isArray(rule.channels) && rule.channels.length > 0
          ? [...new Set(rule.channels)]
          : ['email'];

      const dueSubscriptions = await Subscription.find({
        userId: rule.userId,
        status: SUBSCRIPTION_STATUS.ACTIVE,
        renewalDate: {
          $gte: startOfToday,
          $lte: windowEnd,
        },
      }).lean();

      summary.subscriptionsMatched += dueSubscriptions.length;

      let recipientEmail = null;
      if (channels.includes('email') && dueSubscriptions.length > 0) {
        try {
          recipientEmail = await resolveRecipientEmail(rule.userId);
        } catch (err) {
          summary.errors.push({
            userId: rule.userId,
            error: `Failed to resolve recipient email: ${err.message}`,
          });
        }
      }

      for (const subscription of dueSubscriptions) {
        for (const channel of channels) {
          try {
            const result = await dispatchNotification({
              userId: rule.userId,
              subscription,
              channel,
              daysBefore: rule.daysBefore || 3,
              recipientEmail,
              emailTransport,
              maxAttempts,
            });

            if (result.action === 'sent') {
              summary.sent++;
            } else if (result.action === 'failed') {
              summary.failed++;
              summary.errors.push({
                userId: rule.userId,
                subscriptionId: String(subscription._id),
                channel,
                error: result.log.lastError,
              });
            } else {
              summary.skipped++;
            }
          } catch (err) {
            summary.failed++;
            summary.errors.push({
              userId: rule.userId,
              subscriptionId: String(subscription._id),
              channel,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
    } catch (err) {
      summary.failed++;
      summary.errors.push({
        userId: rule.userId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return summary;
}

// Allow direct CLI execution: `node src/jobs/renewalAlertJob.js`
const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  const mongoUri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!mongoUri) {
    console.error('[RenewalAlertJob] Missing MONGO_URI environment variable');
    process.exit(1);
  }

  mongoose
    .connect(mongoUri)
    .then(async () => {
      const summary = await runRenewalAlertJob();
      console.log('[RenewalAlertJob] Completed:', JSON.stringify(summary));
      await mongoose.disconnect();
      process.exit(0);
    })
    .catch(async (err) => {
      console.error('[RenewalAlertJob] Fatal error:', err);
      await mongoose.disconnect().catch(() => {});
      process.exit(1);
    });
}
