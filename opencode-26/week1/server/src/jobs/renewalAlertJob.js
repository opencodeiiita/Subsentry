import mongoose from 'mongoose';
import { pathToFileURL } from 'node:url';
import { AlertRule } from '../models/AlertRule.js';
import { Subscription } from '../models/Subscription.js';
import { SUBSCRIPTION_STATUS } from '../constants/subscription.constants.js';
import {
    dispatchNotification,
    MAX_ATTEMPTS
} from '../services/notificationDispatcher.js';

export async function runRenewalAlertJob({
    now = new Date(),
    emailTransport,
    maxAttempts = MAX_ATTEMPTS
} = {}) {
    const today = new Date(now);

    if (Number.isNaN(today.getTime())) {
        throw new Error('Invalid date');
    }

    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
        throw new Error('Invalid maximum attempts');
    }

    today.setHours(0, 0, 0, 0);

    const summary = {
        sent: 0,
        failed: 0,
        skipped: 0,
        errors: 0
    };

    const rules = await AlertRule.find({
        enabled: true
    }).lean();

    for (const rule of rules) {
        const targetDate = new Date(today);

        targetDate.setDate(
            today.getDate() + rule.daysBefore
        );

        targetDate.setHours(23, 59, 59, 999);

        const subscriptions = await Subscription.find({
            userId: rule.userId,
            status: SUBSCRIPTION_STATUS.ACTIVE,
            renewalDate: {
                $gte: today,
                $lte: targetDate
            }
        }).lean();

        for (const subscription of subscriptions) {
            const channels = [...new Set(rule.channels)];

            for (const channel of channels) {
                try {
                    const result = await dispatchNotification({
                        userId: rule.userId,
                        subscriptionId: subscription._id,
                        subscriptionName: subscription.name,
                        channel,
                        renewalDate: subscription.renewalDate
                    }, {
                        emailTransport,
                        maxAttempts
                    });

                    summary[result.status.toLowerCase()]++;
                } catch (error) {
                    summary.errors++;

                    console.error(
                        'Unexpected notification dispatch error'
                    );
                }
            }
        }
    }

    return summary;
}

async function main() {
    await import('dotenv/config');

    if (!process.env.MONGO_URI) {
        throw new Error('MONGO_URI is not configured');
    }

    try {
        await mongoose.connect(process.env.MONGO_URI);

        const summary = await runRenewalAlertJob();

        console.log('Renewal alert job completed:', summary);

        if (summary.failed || summary.errors) {
            process.exitCode = 1;
        }
    } finally {
        await mongoose.disconnect();
    }
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    main().catch(() => {
        console.error('Renewal alert job failed');
        process.exitCode = 1;
    });
}
