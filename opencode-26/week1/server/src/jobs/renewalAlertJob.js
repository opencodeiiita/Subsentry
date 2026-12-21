import { pathToFileURL } from 'node:url';
import { AlertRule } from '../models/AlertRule.js';
import { Subscription } from '../models/Subscription.js';
import {
  NotificationLog,
  NOTIFICATION_STATUS,
} from '../models/NotificationLog.js';
import { SUBSCRIPTION_STATUS } from '../constants/subscription.constants.js';
import { dispatchNotification } from '../services/notificationDispatcher.js';

export const DEFAULT_DAYS_BEFORE = 3;
export const DEFAULT_CHANNELS = Object.freeze(['email']);
export const DEFAULT_MAX_ATTEMPTS = 3;

function getWindowBounds(referenceDate, daysBefore) {
  const start = new Date(referenceDate);
  start.setHours(0, 0, 0, 0);

  const end = new Date(start);
  end.setDate(start.getDate() + daysBefore);
  end.setHours(23, 59, 59, 999);

  return { start, end };
}

function resolveUserRule(ruleDoc) {
  if (!ruleDoc) {
    return {
      daysBefore: DEFAULT_DAYS_BEFORE,
      channels: [...DEFAULT_CHANNELS],
      enabled: true,
    };
  }
  return {
    daysBefore: ruleDoc.daysBefore ?? DEFAULT_DAYS_BEFORE,
    channels: Array.isArray(ruleDoc.channels) && ruleDoc.channels.length > 0
      ? [...new Set(ruleDoc.channels)]
      : [...DEFAULT_CHANNELS],
    enabled: ruleDoc.enabled !== false,
  };
}

async function getOrCreateLog({ userId, subscriptionId, renewalDate, channel }) {
  const key = { userId, subscriptionId, renewalDate, channel };
  let log = await NotificationLog.findOne(key);
  if (log) return log;

  try {
    return await NotificationLog.create({
      ...key,
      status: NOTIFICATION_STATUS.PENDING,
      attempts: 0,
    });
  } catch (error) {
    // Handle concurrent inserts hitting the unique compound index gracefully.
    if (error?.code === 11000) {
      return NotificationLog.findOne(key);
    }
    throw error;
  }
}

async function attemptDelivery({
  log,
  subscription,
  maxAttempts,
  now,
  emailTransport,
  resolveUserEmail,
  summary,
}) {
  if (log.status === NOTIFICATION_STATUS.SENT) {
    summary.skippedDuplicates += 1;
    return;
  }

  if (log.status === NOTIFICATION_STATUS.FAILED && log.attempts >= maxAttempts) {
    summary.skippedExhausted += 1;
    return;
  }

  const isRetry = log.status === NOTIFICATION_STATUS.FAILED || log.attempts > 0;
  log.attempts += 1;

  try {
    const recipientEmail =
      log.channel === 'email' && typeof resolveUserEmail === 'function'
        ? await resolveUserEmail(log.userId, subscription)
        : null;

    const result = await dispatchNotification({
      userId: log.userId,
      channel: log.channel,
      subscription,
      recipientEmail,
      emailTransport,
      now,
    });

    log.status = NOTIFICATION_STATUS.SENT;
    log.title = result.title;
    log.message = result.message;
    log.sentAt = new Date(now);
    log.lastError = null;
    await log.save();

    summary.sent += 1;
    if (isRetry) {
      summary.retried += 1;
    }
  } catch (error) {
    log.status = NOTIFICATION_STATUS.FAILED;
    log.lastError = error?.message || 'Notification delivery failed';
    await log.save();

    summary.failed += 1;
    summary.errors.push({
      logId: String(log._id),
      userId: log.userId,
      subscriptionId: String(subscription._id),
      channel: log.channel,
      attempt: log.attempts,
      error: log.lastError,
    });
  }
}

/**
 * Evaluates due active renewals against each user's AlertRule and dispatches or
 * retries email / in-app notifications without duplicating already-sent cycles.
 */
export async function runRenewalAlertJob(options = {}) {
  const {
    now = new Date(),
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    emailTransport = null,
    resolveUserEmail = null,
  } = options;

  const summary = {
    evaluatedUsers: 0,
    evaluatedSubscriptions: 0,
    sent: 0,
    retried: 0,
    failed: 0,
    skippedDisabled: 0,
    skippedDuplicates: 0,
    skippedExhausted: 0,
    errors: [],
  };

  const [rules, activeUserIds] = await Promise.all([
    AlertRule.find().lean(),
    Subscription.distinct('userId', { status: SUBSCRIPTION_STATUS.ACTIVE }),
  ]);

  const rulesByUser = new Map(rules.map((rule) => [rule.userId, rule]));
  const allUserIds = new Set([...rulesByUser.keys(), ...activeUserIds]);
  const processedLogIds = new Set();

  for (const userId of allUserIds) {
    const rule = resolveUserRule(rulesByUser.get(userId));
    if (!rule.enabled) {
      summary.skippedDisabled += 1;
      continue;
    }

    summary.evaluatedUsers += 1;
    const { start, end } = getWindowBounds(now, rule.daysBefore);

    const dueSubscriptions = await Subscription.find({
      userId,
      status: SUBSCRIPTION_STATUS.ACTIVE,
      renewalDate: { $gte: start, $lte: end },
    })
      .sort({ renewalDate: 1 })
      .lean();

    for (const subscription of dueSubscriptions) {
      summary.evaluatedSubscriptions += 1;

      for (const channel of rule.channels) {
        const log = await getOrCreateLog({
          userId,
          subscriptionId: subscription._id,
          renewalDate: subscription.renewalDate,
          channel,
        });
        processedLogIds.add(String(log._id));

        await attemptDelivery({
          log,
          subscription,
          maxAttempts,
          now,
          emailTransport,
          resolveUserEmail,
          summary,
        });
      }
    }
  }

  // Retry any remaining FAILED logs (within attempt cap) whose subscriptions remain active.
  const retryableLogs = await NotificationLog.find({
    status: NOTIFICATION_STATUS.FAILED,
    attempts: { $lt: maxAttempts },
  });

  for (const log of retryableLogs) {
    if (processedLogIds.has(String(log._id))) continue;

    const rule = resolveUserRule(rulesByUser.get(log.userId));
    if (!rule.enabled || !rule.channels.includes(log.channel)) continue;

    const subscription = await Subscription.findById(log.subscriptionId).lean();
    if (!subscription || subscription.status !== SUBSCRIPTION_STATUS.ACTIVE) continue;

    await attemptDelivery({
      log,
      subscription,
      maxAttempts,
      now,
      emailTransport,
      resolveUserEmail,
      summary,
    });
  }

  return summary;
}

const isDirectCliRun =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectCliRun) {
  Promise.all([import('dotenv/config'), import('../config/db.js')])
    .then(async ([, { connectDB }]) => {
      await connectDB();
      const summary = await runRenewalAlertJob();
      console.info('[RenewalAlertJob] Complete:', JSON.stringify(summary));
      process.exit(0);
    })
    .catch((err) => {
      console.error('[RenewalAlertJob] Failed:', err);
      process.exit(1);
    });
}
