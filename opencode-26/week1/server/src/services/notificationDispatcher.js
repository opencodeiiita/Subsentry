
import { NotificationLog } from '../models/NotificationLog.js';

export const MAX_ATTEMPTS = 3;

async function mockEmailTransport(notification) {
    if (process.env.NODE_ENV === 'production') {
        throw new Error('Email transport is not configured');
    }

    console.info(
        '[Notifications] Mock email accepted:',
        notification.idempotencyKey
    );
}

export async function dispatchNotification(
    notification,
    {
        emailTransport = mockEmailTransport,
        maxAttempts = MAX_ATTEMPTS
    } = {}
) {
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
        throw new Error('maxAttempts must be a positive integer');
    }

    const identity = {
        userId: notification.userId,
        subscriptionId: notification.subscriptionId,
        channel: notification.channel,
        renewalDate: notification.renewalDate
    };

    await NotificationLog.init();

    let log;

    try {
        log = await NotificationLog.create({
            ...identity,
            status: 'PENDING',
            attempts: 1
        });
    } catch (error) {
        if (error.code !== 11000) {
            throw error;
        }

        log = await NotificationLog.findOneAndUpdate(
            {
                ...identity,
                status: 'FAILED',
                attempts: { $lt: maxAttempts }
            },
            {
                $set: {
                    status: 'PENDING',
                    lastError: null
                },
                $inc: { attempts: 1 }
            },
            { new: true }
        );

        if (!log) {
            return { status: 'SKIPPED' };
        }
    }

    try {
        if (notification.channel === 'email') {
            await emailTransport({
                ...notification,
                idempotencyKey: log.id
            });
        }
    } catch (error) {
        const code = error?.code;

        const lastError =
            typeof code === 'string' &&
            /^[A-Za-z0-9_-]{1,40}$/.test(code)
                ? `Delivery failed (${code})`
                : 'Notification delivery failed';

        await NotificationLog.updateOne(
            { _id: log._id },
            {
                $set: {
                    status: 'FAILED',
                    lastError
                }
            }
        );

        return { status: 'FAILED' };
    }

    await NotificationLog.updateOne(
        { _id: log._id },
        {
            $set: {
                status: 'SENT',
                lastError: null
            }
        }
    );

    return { status: 'SENT' };
}
