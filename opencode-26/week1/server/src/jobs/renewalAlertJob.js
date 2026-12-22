import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { SUBSCRIPTION_STATUS } from '../constants/subscription.constants.js';
import { AlertRule } from '../models/AlertRule.js';
import {
    NOTIFICATION_CHANNELS,
    NOTIFICATION_STATUSES,
    NotificationLog,
} from '../models/NotificationLog.js';
import { Subscription } from '../models/Subscription.js';
import {
    createNotificationDispatcher,
    formatRenewalNotification,
} from '../services/notificationDispatcher.js';

export const DEFAULT_MAX_ATTEMPTS = 3;

const VALID_CHANNELS = new Set(Object.values(NOTIFICATION_CHANNELS));

function computeAlertWindow(now, daysBefore) {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);

    const end = new Date(start);
    end.setDate(start.getDate() + daysBefore);
    end.setHours(23, 59, 59, 999);

    return { start, end };
}

/**
 * Finds or creates the NotificationLog row for a specific renewal cycle and channel.
 * Handles concurrent inserts via the unique compound index on
 * (userId, subscriptionId, renewalDate, channel).
 */
async function ensureNotificationLog({ userId, subscription, channel, title, message }) {
    const key = {
        userId,
        subscriptionId: subscription._id,
        renewalDate: subscription.renewalDate,
        channel,
    };

    const existing = await NotificationLog.findOne(key);
    if (existing) {
        return existing;
    }

    try {
        return await NotificationLog.create({
            ...key,
            status: NOTIFICATION_STATUSES.PENDING,
            attempts: 0,
            lastError: null,
            title,
            message,
        });
    } catch (err) {
        if (err?.code === 11000) {
            return NotificationLog.findOne(key);
        }
        throw err;
    }
}

/**
 * Evaluates all enabled AlertRules, dispatches due notifications, logs failures,
 * and retries failed deliveries up to maxAttempts without aborting other users.
 */
export async function runRenewalAlertJob({
    now = new Date(),
    maxAttempts = Number(process.env.ALERT_MAX_ATTEMPTS || DEFAULT_MAX_ATTEMPTS),
    dispatcher = createNotificationDispatcher(),
} = {}) {
    const summary = {
        evaluatedRules: 0,
        evaluatedSubscriptions: 0,
        sent: 0,
        failed: 0,
        skippedAlreadySent: 0,
        skippedMaxAttempts: 0,
        errors: [],
    };

    const enabledRules = await AlertRule.find({ enabled: true }).lean();
    summary.evaluatedRules = enabledRules.length;

    for (const rule of enabledRules) {
        const channels = Array.isArray(rule.channels)
            ? [...new Set(rule.channels)].filter((ch) => VALID_CHANNELS.has(ch))
            : [];

        if (channels.length === 0) {
            continue;
        }

        const { start, end } = computeAlertWindow(now, rule.daysBefore || 3);

        // Only active subscriptions qualify; paused and cancelled subscriptions are excluded.
        const dueSubscriptions = await Subscription.find({
            userId: rule.userId,
            status: SUBSCRIPTION_STATUS.ACTIVE,
            renewalDate: { $gte: start, $lte: end },
        })
            .sort({ renewalDate: 1 })
            .lean();

        summary.evaluatedSubscriptions += dueSubscriptions.length;

        for (const subscription of dueSubscriptions) {
            const { title, message } = formatRenewalNotification(subscription, { now });

            for (const channel of channels) {
                let log;
                try {
                    log = await ensureNotificationLog({
                        userId: rule.userId,
                        subscription,
                        channel,
                        title,
                        message,
                    });

                    if (!log) {
                        continue;
                    }

                    if (log.status === NOTIFICATION_STATUSES.SENT) {
                        summary.skippedAlreadySent += 1;
                        continue;
                    }

                    if (log.attempts >= maxAttempts) {
                        summary.skippedMaxAttempts += 1;
                        continue;
                    }

                    await dispatcher.dispatch({
                        logId: log._id,
                        userId: rule.userId,
                        subscription,
                        channel,
                        now,
                    });

                    await NotificationLog.findByIdAndUpdate(log._id, {
                        $set: {
                            status: NOTIFICATION_STATUSES.SENT,
                            lastError: null,
                            sentAt: new Date(now),
                            title,
                            message,
                        },
                        $inc: { attempts: 1 },
                    });

                    summary.sent += 1;
                } catch (error) {
                    const errorMessage = error?.message || 'Notification delivery failed';
                    if (log?._id) {
                        await NotificationLog.findByIdAndUpdate(log._id, {
                            $set: {
                                status: NOTIFICATION_STATUSES.FAILED,
                                lastError: errorMessage,
                                title,
                                message,
                            },
                            $inc: { attempts: 1 },
                        }).catch(() => {});
                    }
                    summary.failed += 1;
                    summary.errors.push({
                        userId: rule.userId,
                        subscriptionId: String(subscription._id),
                        channel,
                        message: errorMessage,
                    });
                }
            }
        }
    }

    return summary;
}

/**
 * Starts a non-blocking recurring interval for renewal alert execution.
 */
export function startRenewalAlertScheduler({
    intervalMs = 60 * 60 * 1000,
    onError = (err) => console.error('[RenewalAlertJob Error]', err),
    ...jobOptions
} = {}) {
    const timer = setInterval(() => {
        runRenewalAlertJob(jobOptions).catch(onError);
    }, intervalMs);

    if (typeof timer.unref === 'function') {
        timer.unref();
    }

    return timer;
}

const isMainEntry =
    Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainEntry) {
    import('../config/db.js')
        .then(({ connectDB }) => connectDB())
        .then(() => runRenewalAlertJob())
        .then(async (summary) => {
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
