import { Schema, model } from 'mongoose';
import {
  BILLING_CYCLES,
  SUBSCRIPTION_CATEGORIES,
  SUBSCRIPTION_SOURCES,
  SUBSCRIPTION_STATUS,
  DEFAULT_CURRENCY,
} from '../constants/subscription.constants.js';

const subscriptionSchema = new Schema(
  {
    userId: {
      type: String,
      required: true,
      index: true,
    },
    sourceCandidateId: {
      type: Schema.Types.ObjectId,
      ref: 'SubscriptionCandidate',
      default: undefined,
      select: false,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    amount: {
      type: Number,
      required: true,
      min: 0,
    },
    currency: {
      type: String,
      default: DEFAULT_CURRENCY,
      uppercase: true,
    },
    billingCycle: {
      type: String,
      enum: Object.values(BILLING_CYCLES),
      required: true,
    },
    category: {
      type: String,
      enum: Object.values(SUBSCRIPTION_CATEGORIES),
      default: SUBSCRIPTION_CATEGORIES.OTHER,
    },
    renewalDate: {
      type: Date,
      required: true,
    },
    isTrial: {
      type: Boolean,
      default: false,
    },
    trialEndsAt: {
      type: Date,
    },
    source: {
      type: String,
      enum: Object.values(SUBSCRIPTION_SOURCES),
      default: SUBSCRIPTION_SOURCES.MANUAL,
    },
    status: {
      type: String,
      enum: Object.values(SUBSCRIPTION_STATUS),
      default: SUBSCRIPTION_STATUS.ACTIVE,
    },
  },
  { timestamps: true }
);

subscriptionSchema.index(
  { userId: 1, sourceCandidateId: 1 },
  { unique: true, partialFilterExpression: { sourceCandidateId: { $type: 'objectId' } } }
);

export const Subscription = model('Subscription', subscriptionSchema);
