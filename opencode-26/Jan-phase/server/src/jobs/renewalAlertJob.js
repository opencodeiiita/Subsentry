import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import { AlertRule } from '../models/AlertRule.js';
import { Subscription } from '../models/Subscription.js';
import { SUBSCRIPTION_STATUS } from '../constants/subscription.constants.js';
import { closeExpiredAttempts, dispatchNotification } from '../services/notificationDispatcher.js';
import { NotificationLog } from '../models/NotificationLog.js';

const DEFAULT_RENEWAL_ALERT_INTERVAL_MS = 24 * 60 * 60 * 1000;

let renewalAlertTimer = null;
let renewalAlertRun = null;

// Each invocation retries eligible failures once. Renewal dates are UTC calendar days.
export async function runRenewalAlertJob({ now = new Date(), emailTransport } = {}) {
  await NotificationLog.init();
  await closeExpiredAttempts();
  const totals = { sent: 0, failed: 0, skipped: 0 };
  const start = new Date(now);
  start.setUTCHours(0, 0, 0, 0);

  for await (const rule of AlertRule.find({ enabled: true }).lean().cursor()) {
    const channels = new Set(rule.channels.filter(c => c === 'email' || c === 'in-app'));
    if (!channels.size) continue;
    const end = new Date(start);
    end.setUTCDate(end.getUTCDate() + rule.daysBefore + 1);
    const due = Subscription.find({
      userId: rule.userId,
      status: SUBSCRIPTION_STATUS.ACTIVE,
      renewalDate: { $gte: start, $lt: end },
    }).select('userId name amount currency renewalDate').lean().cursor();

    for await (const subscription of due) {
      for (const channel of channels) {
        const outcome = await dispatchNotification(subscription, channel, emailTransport);
        totals[outcome]++;
      }
    }
  }
  return totals;
}

/**
 * Start the periodic renewal-alert runner. Calling this more than once is safe
 * and returns the existing timer. The timer is unref'd so it never keeps a
 * shutting-down process alive on its own.
 */
export function startRenewalAlertScheduler({
  intervalMs = Number(process.env.RENEWAL_ALERT_INTERVAL_MS) || DEFAULT_RENEWAL_ALERT_INTERVAL_MS,
  logger = console,
} = {}) {
  if (renewalAlertTimer) return renewalAlertTimer;

  const delay = Math.max(1000, Number(intervalMs) || DEFAULT_RENEWAL_ALERT_INTERVAL_MS);
  renewalAlertTimer = setInterval(() => {
    if (renewalAlertRun) return;
    renewalAlertRun = runRenewalAlertJob()
      .catch((error) => {
        logger.error?.(
          JSON.stringify({
            level: 'error',
            msg: 'renewal alert job failed',
            error: error?.name || 'Error',
          })
        );
      })
      .finally(() => {
        renewalAlertRun = null;
      });
  }, delay);
  renewalAlertTimer.unref?.();
  return renewalAlertTimer;
}

/**
 * Clear the scheduler timer and wait for an in-flight run (if any) to finish.
 * Safe to call repeatedly and before the scheduler was ever started.
 */
export async function stopRenewalAlertScheduler() {
  if (renewalAlertTimer) {
    clearInterval(renewalAlertTimer);
    renewalAlertTimer = null;
  }
  if (renewalAlertRun) {
    await renewalAlertRun;
  }
}

// Schedule from the server directory: node src/jobs/renewalAlertJob.js
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await import('dotenv/config');
    const { connectDB } = await import('../config/db.js');
    await connectDB();
    const totals = await runRenewalAlertJob();
    console.log('Renewal alerts', totals);
    if (totals.failed) process.exitCode = 1;
  } catch (error) {
    console.error('Renewal alert job failed:', error.name);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}
