import { Schema, model } from 'mongoose';

const notificationLogSchema = new Schema({
  userId: { type: String, required: true },
  subscriptionId: { type: Schema.Types.ObjectId, ref: 'Subscription', required: true },
  renewalDate: { type: Date, required: true },
  channel: { type: String, enum: ['email', 'in-app'], required: true },
  status: { type: String, enum: ['PENDING', 'SENT', 'FAILED'], default: 'PENDING', required: true },
  attempts: { type: Number, min: 0, default: 0 },
  lastError: { type: String, default: null },
  readAt: { type: Date, default: null },
  sentAt: { type: Date, default: null },
  title: { type: String, required: true },
  message: { type: String, required: true },
  leaseToken: { type: String, select: false },
  leaseUntil: { type: Date, select: false },
}, { timestamps: true });

notificationLogSchema.index(
  { userId: 1, subscriptionId: 1, renewalDate: 1, channel: 1 },
  { unique: true, name: 'unique_renewal_delivery' }
);
notificationLogSchema.index({ userId: 1, channel: 1, status: 1, createdAt: -1 });

export const NotificationLog = model('NotificationLog', notificationLogSchema);
