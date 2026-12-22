import 'dotenv/config';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import { AlertRule } from '../models/AlertRule.js';
import { NotificationLog } from '../models/NotificationLog.js';
import { Subscription } from '../models/Subscription.js';
import { SUBSCRIPTION_STATUS } from '../constants/subscription.constants.js';
import { DEFAULT_MAX_ATTEMPTS, dispatchNotification } from '../services/notificationDispatcher.js';

function renewalWindow(now, daysBefore) {
  const start = new Date(now);
  start.setUTCHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + daysBefore + 1);
  return { start, end };
}

export async function runRenewalAlertJob({
  now = new Date(), maxAttempts = DEFAULT_MAX_ATTEMPTS, resolveRecipient, emailTransport,
} = {}) {
  if (Number.isNaN(new Date(now).getTime())) throw new Error('Invalid job date.');
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) {
    throw new Error('maxAttempts must be between 1 and 10.');
  }
  // Delivery claims rely on this unique index, including when jobs overlap.
  await NotificationLog.createIndexes();
  const totals = { sent: 0, failed: 0, skipped: 0, errors: 0 };
  const rules = AlertRule.find({ enabled: true }).lean().cursor();
  for await (const rule of rules) {
    const days = Number(rule.daysBefore);
    if (!Number.isInteger(days) || days < 1 || days > 30) {
      totals.errors++;
      continue;
    }
    const channels = [...new Set(rule.channels || [])].filter((c) => ['email', 'in-app'].includes(c));
    if (!channels.length) continue;
    const { start, end } = renewalWindow(now, days);
    try {
      const subscriptions = Subscription.find({
        userId: rule.userId,
        status: SUBSCRIPTION_STATUS.ACTIVE,
        renewalDate: { $gte: start, $lt: end },
      }).lean().cursor();
      for await (const subscription of subscriptions) {
        for (const channel of channels) {
          try {
            const result = await dispatchNotification({
              userId: rule.userId, subscription, channel, maxAttempts, resolveRecipient, emailTransport,
            });
            totals[result]++;
          } catch {
            totals.errors++;
          }
        }
      }
    } catch {
      totals.errors++;
    }
  }
  return totals;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const { connectDB } = await import('../config/db.js');
    await connectDB();
    const totals = await runRenewalAlertJob();
    console.log('Renewal alert job:', JSON.stringify(totals));
    if (totals.failed || totals.errors) process.exitCode = 1;
  } catch {
    console.error('Renewal alert job failed. Check database configuration and connectivity.');
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}
