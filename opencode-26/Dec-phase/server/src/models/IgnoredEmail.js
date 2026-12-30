import { Schema, model } from 'mongoose';

const NINETY_DAYS = 90 * 24 * 60 * 60;

/**
 * IgnoredEmail Model
 * Emails a scan already checked and found not to be subscriptions, so that
 * scanning an overlapping range does not download them again. Holds IDs only,
 * never email content. Records expire, so later parser improvements get
 * another look at them.
 */
const ignoredEmailSchema = new Schema({
    userId: {
        type: String,
        required: true,
    },
    messageId: {
        type: String,
        required: true,
    },
    createdAt: {
        type: Date,
        default: Date.now,
        expires: NINETY_DAYS,
    },
});

ignoredEmailSchema.index({ userId: 1, messageId: 1 }, { unique: true });

export const IgnoredEmail = model('IgnoredEmail', ignoredEmailSchema);
