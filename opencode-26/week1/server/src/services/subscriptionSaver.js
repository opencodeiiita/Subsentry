import { Subscription } from '../models/Subscription.js';
import { SubscriptionCandidate } from '../models/SubscriptionCandidate.js';
import { validateSubscriptionInput } from '../validators/subscription.validator.js';
import { createHash } from 'crypto';
import {
    BILLING_CYCLES,
    SUBSCRIPTION_SOURCES,
    SUBSCRIPTION_STATUS,
    SUBSCRIPTION_CATEGORIES,
} from '../constants/subscription.constants.js';

/**
 * Subscription Saver Service
 * Scans only stage candidates. Approval is the only path to an active subscription.
 */

// Category detection based on service name
const SERVICE_CATEGORIES = {
    'Netflix': SUBSCRIPTION_CATEGORIES.ENTERTAINMENT,
    'Disney+': SUBSCRIPTION_CATEGORIES.ENTERTAINMENT,
    'HBO Max': SUBSCRIPTION_CATEGORIES.ENTERTAINMENT,
    'Spotify': SUBSCRIPTION_CATEGORIES.MUSIC,
    'YouTube Premium': SUBSCRIPTION_CATEGORIES.MUSIC,
    'Apple': SUBSCRIPTION_CATEGORIES.ENTERTAINMENT,
    'GitHub': SUBSCRIPTION_CATEGORIES.PRODUCTIVITY,
    'Notion': SUBSCRIPTION_CATEGORIES.PRODUCTIVITY,
    'Slack': SUBSCRIPTION_CATEGORIES.PRODUCTIVITY,
    'Canva': SUBSCRIPTION_CATEGORIES.PRODUCTIVITY,
    'Adobe': SUBSCRIPTION_CATEGORIES.PRODUCTIVITY,
    'Microsoft 365': SUBSCRIPTION_CATEGORIES.PRODUCTIVITY,
    'Dropbox': SUBSCRIPTION_CATEGORIES.PRODUCTIVITY,
    'Google': SUBSCRIPTION_CATEGORIES.PRODUCTIVITY,
    'Grammarly': SUBSCRIPTION_CATEGORIES.EDUCATION,
    'LinkedIn': SUBSCRIPTION_CATEGORIES.PRODUCTIVITY,
    'VPN Service': SUBSCRIPTION_CATEGORIES.OTHER,
    'PlayStation': SUBSCRIPTION_CATEGORIES.ENTERTAINMENT,
    'Xbox': SUBSCRIPTION_CATEGORIES.ENTERTAINMENT,
    'Nintendo': SUBSCRIPTION_CATEGORIES.ENTERTAINMENT,
    'Amazon Prime': SUBSCRIPTION_CATEGORIES.ENTERTAINMENT,
    'Zoom': SUBSCRIPTION_CATEGORIES.PRODUCTIVITY,
};

const REVIEW_FIELDS = ['name', 'amount', 'currency', 'billingCycle', 'category', 'renewalDate'];
const REVIEW_PROJECTION = 'vendorName confidenceScore signals status extractedData.amount ' +
    'extractedData.currency extractedData.billingCycle extractedData.renewalDate ' +
    'extractedData.transactionType metadata.originalSender metadata.originalSubject metadata.emailTimestamp';

export class ReviewError extends Error {
    constructor(status, message, fields = []) {
        super(message);
        this.status = status;
        this.fields = fields;
    }
}

// The parser uses the email timestamp as a placeholder, not a confirmed renewal.
function reviewData(candidate) {
    const { amount, currency, billingCycle, renewalDate, transactionType } = candidate.extractedData ?? {};
    const sent = candidate.metadata?.emailTimestamp;
    const placeholder = sent && renewalDate?.getTime() === sent.getTime();
    return {
        amount: amount ?? null,
        currency: currency || 'USD',
        billingCycle: billingCycle || BILLING_CYCLES.MONTHLY,
        category: SERVICE_CATEGORIES[candidate.vendorName] || SUBSCRIPTION_CATEGORIES.OTHER,
        renewalDate: placeholder ? null : renewalDate ?? null,
        transactionType,
    };
}

export async function listCandidates(userId, status) {
    if (!SubscriptionCandidate.schema.path('status').enumValues.includes(status)) {
        throw new ReviewError(400, 'Invalid candidate status.');
    }
    const candidates = await SubscriptionCandidate.find({ userId, status })
        .select(REVIEW_PROJECTION).sort({ createdAt: -1, _id: -1 }).limit(50).lean();
    return candidates.map(candidate => ({ ...candidate, extractedData: reviewData(candidate) }));
}

function approvalFields(candidate, overrides) {
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides) ||
        Object.keys(overrides).some(key => !REVIEW_FIELDS.includes(key))) {
        throw new ReviewError(400, 'Only editable subscription fields are allowed.');
    }
    const result = validateSubscriptionInput({
        name: candidate.vendorName,
        ...reviewData(candidate),
        ...overrides,
        source: SUBSCRIPTION_SOURCES.GMAIL,
        status: SUBSCRIPTION_STATUS.ACTIVE,
    });
    if (!result.valid) {
        throw new ReviewError(400, result.errors[0].message, result.errors);
    }
    return result.data;
}

// Match only the same user's active plan. Collation treats punctuation literally.
async function createOrMerge(userId, fields) {
    const { name, amount, currency, billingCycle, status } = fields;
    const plan = { userId, name, amount, currency, billingCycle, status };
    const existing = () => Subscription.exists(plan).collation({ locale: 'en', strength: 2 });
    if (await existing()) return 'MERGED';

    // Different receipts can be approved concurrently. Use Mongo's unique _id to
    // arbitrate simultaneous inserts without requiring a replica set or new index.
    const identity = JSON.stringify([userId, name.toLowerCase(), amount, currency, billingCycle]);
    const _id = createHash('sha256').update(identity).digest('hex').slice(0, 24);
    try {
        await Subscription.create({ ...fields, userId, _id });
    } catch (error) {
        if (error.code !== 11000) throw error;
        if (await existing()) return 'MERGED';
        // A previously imported plan with this ID may have been edited or cancelled.
        await Subscription.create({ ...fields, userId });
    }
    return 'APPROVED';
}

async function getCandidate(userId, id) {
    if (typeof id !== 'string' || !/^[a-f\d]{24}$/i.test(id)) {
        throw new ReviewError(400, 'Invalid candidate ID.');
    }
    const candidate = await SubscriptionCandidate.findOne({ _id: id, userId });
    if (!candidate) throw new ReviewError(404, 'Candidate not found.');
    return candidate;
}

export async function reviewCandidate(userId, id, action, overrides = {}) {
    const candidate = await getCandidate(userId, id);
    const reject = action === 'REJECTED';
    if (candidate.status !== 'PENDING') {
        if (reject !== (candidate.status === 'REJECTED')) {
            throw new ReviewError(409, 'This candidate has already been reviewed.');
        }
        return { id, status: candidate.status };
    }

    const fields = reject ? null : approvalFields(candidate, overrides);
    const owner = { _id: candidate._id, userId };
    // Only one request can leave PENDING, including races between reject and approve.
    const claim = await SubscriptionCandidate.updateOne({ ...owner, status: 'PENDING' }, { $set: { status: action } });
    if (!claim.modifiedCount) {
        const current = await getCandidate(userId, id);
        if (current.status === 'PENDING' || reject !== (current.status === 'REJECTED')) {
            throw new ReviewError(409, 'Candidate changed. Refresh and try again.');
        }
        return { id, status: current.status };
    }
    if (reject) return { id, status: action };

    try {
        const status = await createOrMerge(userId, fields);
        if (status === 'MERGED') {
            await SubscriptionCandidate.updateOne(owner, { $set: { status } });
        }
        return { id, status };
    } catch (error) {
        await SubscriptionCandidate.updateOne({ ...owner, status: action }, { $set: { status: 'PENDING' } });
        throw error;
    }
}

/**
 * Save multiple candidates from parsed emails
 * V2 Logic: Persist as SubscriptionCandidate instead of direct Subscription
 */
export const saveCandidates = async (parsedEmails, userId) => {
    const results = {
        saved: 0,
        skipped: 0,
        errors: 0,
        lowConfidence: 0,
        details: []
    };

    const CONFIDENCE_THRESHOLD = 40; // Only save valid-looking ones

    for (const email of parsedEmails) {
        try {
            // 1. Skip if missing parsed data or low confidence
            if (!email.parsed || !email.vendorName || typeof email.messageId !== 'string' || !email.messageId.trim()) {
                results.errors++;
                continue;
            }

            if (email.confidenceScore < CONFIDENCE_THRESHOLD) {
                results.lowConfidence++;
                continue;
            }

            // Insert once per mailbox/message. Never reset a decision on rescan.
            const dedupeHash = createHash('sha256')
                .update(`${userId}:${email.messageId}:${email.vendorName}`)
                .digest('hex');

            const data = email.extractedData || {};
            const candidate = {
                userId,
                messageId: email.messageId,
                vendorName: email.vendorName,
                rawVendor: email.rawVendor,
                vendorIcon: email.vendorIcon,
                confidenceScore: email.confidenceScore,
                dedupeHash,
                extractedData: {
                    ...data,
                    transactionType: data.transactionType ?? data.transactionTypes,
                },
                status: 'PENDING',
                signals: email.signals,
                metadata: {
                    originalSubject: email.originalSubject,
                    originalSender: email.originalSender,
                    emailTimestamp: email.emailTimestamp || undefined
                }
            };
            const insert = await SubscriptionCandidate.updateOne(
                { userId, messageId: email.messageId },
                { $setOnInsert: candidate },
                { upsert: true, runValidators: true }
            );
            if (!insert.upsertedCount) {
                results.skipped++;
                results.details.push({ vendor: email.vendorName, status: 'EXISTS_MSG' });
                continue;
            }
            results.saved++;
            results.details.push({ vendor: email.vendorName, status: 'SAVED' });

        } catch (error) {
            if (error.code === 11000) {
                results.skipped++;
                continue;
            }
            results.errors++;
        }
    }

    return results;
};
