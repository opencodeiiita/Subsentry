import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import { AlertRule } from '../models/AlertRule.js';
import { Subscription } from '../models/Subscription.js';
import { SUBSCRIPTION_STATUS } from '../constants/subscription.constants.js';
import { closeExpiredAttempts, dispatchNotification } from '../services/notificationDispatcher.js';
import { NotificationLog } from '../models/NotificationLog.js';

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
const DAY_MS = 24 * 60 * 60 * 1000;
let renewalTimer = null;
let renewalRunning = false;

export function startRenewalAlertJob(intervalMs = DAY_MS) {
  if (renewalTimer) return renewalTimer;
  renewalTimer = setInterval(async () => {
    if (renewalRunning) return;
    renewalRunning = true;
    try {
      await runRenewalAlertJob();
    } catch (error) {
      console.error(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: 'error',
          event: 'renewal_alert_job_failed',
          error: error.name,
        }),
      );
    } finally {
      renewalRunning = false;
    }
  }, intervalMs);
  renewalTimer.unref?.();
  return renewalTimer;
}

export function stopRenewalAlertJob() {
  if (!renewalTimer) return false;
  clearInterval(renewalTimer);
  renewalTimer = null;
  return true;
}
