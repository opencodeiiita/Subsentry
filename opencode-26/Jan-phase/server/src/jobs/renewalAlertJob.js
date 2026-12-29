import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import { AlertRule } from '../models/AlertRule.js';
import { Subscription } from '../models/Subscription.js';
import { SUBSCRIPTION_STATUS } from '../constants/subscription.constants.js';
import { closeExpiredAttempts, dispatchNotification } from '../services/notificationDispatcher.js';
import { NotificationLog } from '../models/NotificationLog.js';

const DEFAULT_INTERVAL_MS = 60 * 60 * 1000;

let activeTimer = null;
let inFlightRun = null;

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

export function stopRenewalAlertScheduler() {
  if (!activeTimer) {
    return false;
  }
  clearInterval(activeTimer);
  activeTimer = null;
  return true;
}

export async function waitForRenewalAlertIdle() {
  if (inFlightRun) {
    await inFlightRun;
  }
}

export function startRenewalAlertScheduler({
  intervalMs = Number(process.env.RENEWAL_ALERT_INTERVAL_MS) || DEFAULT_INTERVAL_MS,
  runJob = runRenewalAlertJob,
  onError,
} = {}) {
  const safeIntervalMs =
    Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : DEFAULT_INTERVAL_MS;

  if (activeTimer) {
    stopRenewalAlertScheduler();
  }

  activeTimer = setInterval(() => {
    if (inFlightRun) {
      return;
    }
    inFlightRun = Promise.resolve()
      .then(() => runJob())
      .catch((error) => {
        if (typeof onError === 'function') {
          onError(error);
        } else {
          console.error(
            JSON.stringify({
              timestamp: new Date().toISOString(),
              level: 'error',
              event: 'renewal_alert_job_failed',
              errorName: error?.name || 'Error',
              errorMessage: error?.message || 'Unexpected error',
            }),
          );
        }
      })
      .finally(() => {
        inFlightRun = null;
      });
  }, safeIntervalMs);

  activeTimer.unref?.();

  return {
    stop: stopRenewalAlertScheduler,
    waitForIdle: waitForRenewalAlertIdle,
    isActive: () => activeTimer !== null,
  };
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
