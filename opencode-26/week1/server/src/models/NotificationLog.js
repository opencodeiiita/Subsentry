import { Schema, model } from 'mongoose';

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
      enum: ['email', 'in-app'],
      required: true,
    },
    renewalDate: {
      type: Date,
      required: true,
    },
    status: {
      type: String,
      enum: ['PENDING', 'SENT', 'FAILED'],
      default: 'PENDING',
      index: true,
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
    title: {
      type: String,
      default: '',
    },
    message: {
      type: String,
      default: '',
    },
    sentAt: {
      type: Date,
      default: null,
    },
    readAt: {
      type: Date,
      default: null,
    },
    metadata: {
      type: Schema.Types.Mixed,
      default: {},
    },
  },
  { timestamps: true }
);

// Prevent duplicate notifications for the same user/subscription/renewal cycle/channel
notificationLogSchema.index(
  { userId: 1, subscriptionId: 1, renewalDate: 1, channel: 1 },
  { unique: true }
);

export const NotificationLog = model('NotificationLog', notificationLogSchema);
