import { Schema, model } from 'mongoose';

const notificationLogSchema = new Schema(
    {
        userId: {
            type: String,
            required: true
        },
        subscriptionId: {
            type: Schema.Types.ObjectId,
            ref: 'Subscription',
            required: true
        },
        channel: {
            type: String,
            enum: ['email', 'in-app'],
            required: true
        },
        renewalDate: {
            type: Date,
            required: true
        },
        status: {
            type: String,
            enum: ['PENDING', 'SENT', 'FAILED'],
            default: 'PENDING'
        },
        attempts: {
            type: Number,
            default: 0,
            min: 0,
            validate: Number.isInteger
        },
        lastError: {
            type: String,
            default: null
        },
        readAt: {
            type: Date,
            default: null
        }
    },
    { timestamps: true }
);

notificationLogSchema.index(
    {
        userId: 1,
        subscriptionId: 1,
        renewalDate: 1,
        channel: 1
    },
    { unique: true }
);

notificationLogSchema.index({
    userId: 1,
    channel: 1,
    status: 1,
    createdAt: -1
});

export const NotificationLog = model(
    'NotificationLog',
    notificationLogSchema
);
