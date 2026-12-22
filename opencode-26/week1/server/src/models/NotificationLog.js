import { Schema, model } from 'mongoose';

export const NOTIFICATION_CHANNELS = Object.freeze({
    EMAIL: 'email',
    IN_APP: 'in-app',
});

export const NOTIFICATION_STATUSES = Object.freeze({
    PENDING: 'PENDING',
    SENT: 'SENT',
    FAILED: 'FAILED',
});

const notificationLogSchema = new Schema(
    {
        userId: {
            type: String,
            required: true,
            index: true,
        },
        subscriptionId: {
            type: Schema.Types.ObjectId,
            ref: 'Subscription',
            required: true,
            index: true,
        },
        channel: {
            type: String,
            enum: Object.values(NOTIFICATION_CHANNELS),
            required: true,
        },
        renewalDate: {
            type: Date,
            required: true,
        },
        status: {
            type: String,
            enum: Object.values(NOTIFICATION_STATUSES),
            default: NOTIFICATION_STATUSES.PENDING,
            required: true,
        },
        attempts: {
            type: Number,
            default: 0,
            min: 0,
        },
        lastError: {
            type: String,
            default: null,
        },
        readAt: {
            type: Date,
            default: null,
        },
        sentAt: {
            type: Date,
            default: null,
        },
        title: {
            type: String,
            default: '',
        },
        message: {
            type: String,
            default: '',
        },
    },
    { timestamps: true }
);

// Prevent duplicate notifications per user, subscription, renewal cycle, and channel.
notificationLogSchema.index(
    { userId: 1, subscriptionId: 1, renewalDate: 1, channel: 1 },
    { unique: true }
);

notificationLogSchema.index({ userId: 1, channel: 1, status: 1, createdAt: -1 });

export const NotificationLog = model('NotificationLog', notificationLogSchema);
