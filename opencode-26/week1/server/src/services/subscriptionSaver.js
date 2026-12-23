import { Subscription } from '../models/Subscription.js';
import { SubscriptionCandidate } from '../models/SubscriptionCandidate.js';
import { validateSubscriptionInput } from '../validators/subscription.validator.js';
import { createHash } from 'crypto';
import mongoose from 'mongoose';
import {
    BILLING_CYCLES,
    DEFAULT_CURRENCY,
    SUBSCRIPTION_SOURCES,
    SUBSCRIPTION_STATUS,
    SUBSCRIPTION_CATEGORIES,
} from '../constants/subscription.constants.js';
import { validateSubscriptionInput } from '../validators/subscription.validator.js';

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

const escapeRegExp = (value = '') => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Check if subscription already exists (deduplication)
 */
const findExisting = async (userId, name, amount = null, currency = null) => {
    const escapedName = String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const query = {
        userId,
        name: { $regex: new RegExp(`^${escapedName}$`, 'i') },
    };

    if (amount !== null && amount !== undefined && Number.isFinite(Number(amount)) && Number(amount) >= 0) {
        query.amount = Number(amount);
    }
    if (currency) query.currency = currency;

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

const VALID_CANDIDATE_STATUSES = new Set(['PENDING', 'APPROVED', 'REJECTED', 'MERGED']);

export const listCandidatesForUser = async (userId, { status = 'PENDING', limit = 50 } = {}) => {
    const normalizedLimit = Math.min(Math.max(Number.parseInt(String(limit), 10) || 50, 1), 100);
    const query = { userId };

    if (status && status !== 'ALL') {
        const upperStatus = String(status).toUpperCase();
        if (VALID_CANDIDATE_STATUSES.has(upperStatus)) {
            query.status = upperStatus;
        }
    }

    return SubscriptionCandidate.find(query)
        .select(
            '_id userId messageId vendorName rawVendor vendorIcon confidenceScore dedupeHash extractedData status signals metadata createdAt updatedAt'
        )
        .sort({ createdAt: -1, confidenceScore: -1 })
        .limit(normalizedLimit)
        .lean();
};

const buildApprovalValidation = (candidate, overrides = {}) => {
    const extracted = candidate.extractedData || {};
    const name = overrides.name !== undefined ? overrides.name : candidate.vendorName;
    const rawAmount = overrides.amount !== undefined ? overrides.amount : extracted.amount;
    const rawRenewalDate =
        overrides.renewalDate !== undefined ? overrides.renewalDate : extracted.renewalDate;

    const missingFields = [];
    if (
        rawAmount === null ||
        rawAmount === undefined ||
        rawAmount === '' ||
        Number.isNaN(Number(rawAmount))
    ) {
        missingFields.push('amount');
    }
    if (
        rawRenewalDate === null ||
        rawRenewalDate === undefined ||
        (typeof rawRenewalDate === 'string' && !rawRenewalDate.trim())
    ) {
        missingFields.push('renewalDate');
    }

    if (missingFields.length > 0) {
        return {
            ok: false,
            statusCode: 400,
            error: `Missing required fields for approval: ${missingFields.join(', ')}`,
            missingFields,
        };
    }

    const defaultCategory = SERVICE_CATEGORIES[String(name).trim()] || SUBSCRIPTION_CATEGORIES.OTHER;
    const isTrial =
        overrides.isTrial !== undefined
            ? Boolean(overrides.isTrial)
            : Boolean(extracted.transactionType?.includes('trial'));

    const candidatePayload = {
        name,
        amount: Number(rawAmount),
        currency: overrides.currency ?? extracted.currency ?? DEFAULT_CURRENCY,
        billingCycle: overrides.billingCycle ?? extracted.billingCycle ?? BILLING_CYCLES.MONTHLY,
        category: overrides.category ?? defaultCategory,
        renewalDate: rawRenewalDate,
        isTrial,
        source: SUBSCRIPTION_SOURCES.GMAIL,
        status: SUBSCRIPTION_STATUS.ACTIVE,
    };

    const { data, errors } = validateSubscriptionInput(candidatePayload);
    if (errors.length > 0) {
        return {
            ok: false,
            statusCode: 400,
            error: errors[0].message,
            errors,
            missingFields: errors
                .map((e) => e.field)
                .filter((field) => field === 'amount' || field === 'renewalDate'),
        };
    }

    return { ok: true, data };
};

export const approveCandidateForUser = async (userId, candidateId, overrides = {}) => {
    if (!mongoose.Types.ObjectId.isValid(candidateId)) {
        return { ok: false, statusCode: 400, error: 'Invalid candidate ID' };
    }

    const existingCandidate = await SubscriptionCandidate.findOne({ _id: candidateId, userId });
    if (!existingCandidate) {
        return { ok: false, statusCode: 404, error: 'Candidate not found' };
    }

    // Idempotent handling if already approved or merged.
    if (existingCandidate.status === 'APPROVED' || existingCandidate.status === 'MERGED') {
        const existingSub =
            (await findExisting(userId, existingCandidate.vendorName, existingCandidate.extractedData?.amount)) ||
            (await findExisting(userId, existingCandidate.vendorName, null));

        return {
            ok: true,
            statusCode: 200,
            alreadyProcessed: true,
            merged: existingCandidate.status === 'MERGED',
            candidate: existingCandidate,
            subscription: existingSub || null,
        };
    }

    if (existingCandidate.status === 'REJECTED') {
        return { ok: false, statusCode: 409, error: 'Rejected candidates cannot be approved' };
    }

    const validation = buildApprovalValidation(existingCandidate, overrides);
    if (!validation.ok) {
        return validation;
    }

    // Atomically transition PENDING -> APPROVED so double-clicks cannot create duplicate subscriptions.
    const claimed = await SubscriptionCandidate.findOneAndUpdate(
        { _id: candidateId, userId, status: 'PENDING' },
        { $set: { status: 'APPROVED' } },
        { new: true }
    );

    if (!claimed) {
        const current = await SubscriptionCandidate.findOne({ _id: candidateId, userId });
        if (!current) {
            return { ok: false, statusCode: 404, error: 'Candidate not found' };
        }
        if (current.status === 'APPROVED' || current.status === 'MERGED') {
            const existingSub =
                (await findExisting(userId, current.vendorName, current.extractedData?.amount)) ||
                (await findExisting(userId, current.vendorName, null));
            return {
                ok: true,
                statusCode: 200,
                alreadyProcessed: true,
                merged: current.status === 'MERGED',
                candidate: current,
                subscription: existingSub || null,
            };
        }
        return { ok: false, statusCode: 409, error: `Candidate is ${current.status}` };
    }

    try {
        const validated = validation.data;
        const duplicateSub = await findExisting(userId, validated.name, validated.amount);

        if (duplicateSub) {
            claimed.status = 'MERGED';
            claimed.vendorName = validated.name;
            claimed.extractedData = {
                ...claimed.extractedData,
                amount: validated.amount,
                currency: validated.currency,
                billingCycle: validated.billingCycle,
                renewalDate: validated.renewalDate,
            };
            await claimed.save();

            return {
                ok: true,
                statusCode: 200,
                alreadyProcessed: false,
                merged: true,
                candidate: claimed,
                subscription: duplicateSub,
            };
        }

        const subscription = await Subscription.create({
            ...validated,
            userId,
        });

        claimed.vendorName = validated.name;
        claimed.extractedData = {
            ...claimed.extractedData,
            amount: validated.amount,
            currency: validated.currency,
            billingCycle: validated.billingCycle,
            renewalDate: validated.renewalDate,
        };
        await claimed.save();

        return {
            ok: true,
            statusCode: 200,
            alreadyProcessed: false,
            merged: false,
            candidate: claimed,
            subscription,
        };
    } catch (error) {
        // Restore PENDING if subscription creation failed unexpectedly.
        await SubscriptionCandidate.updateOne(
            { _id: claimed._id, userId, status: 'APPROVED' },
            { $set: { status: 'PENDING' } }
        ).catch(() => {});
        throw error;
    }
};

export const rejectCandidateForUser = async (userId, candidateId) => {
    if (!mongoose.Types.ObjectId.isValid(candidateId)) {
        return { ok: false, statusCode: 400, error: 'Invalid candidate ID' };
    }

    const candidate = await SubscriptionCandidate.findOne({ _id: candidateId, userId });
    if (!candidate) {
        return { ok: false, statusCode: 404, error: 'Candidate not found' };
    }

    if (candidate.status === 'APPROVED' || candidate.status === 'MERGED') {
        return { ok: false, statusCode: 409, error: 'Approved candidates cannot be rejected' };
    }

    if (candidate.status === 'REJECTED') {
        return { ok: true, statusCode: 200, alreadyProcessed: true, candidate };
    }

    candidate.status = 'REJECTED';
    await candidate.save();
    return { ok: true, statusCode: 200, alreadyProcessed: false, candidate };
};

export const batchApproveCandidatesForUser = async (
    userId,
    candidateIds = [],
    overridesById = {}
) => {
    const uniqueIds = [...new Set(candidateIds.map((id) => String(id)))];
    const results = {
        approved: [],
        merged: [],
        alreadyProcessed: [],
        failed: [],
    };

    for (const id of uniqueIds) {
        const outcome = await approveCandidateForUser(userId, id, overridesById?.[id] || {});
        if (!outcome.ok) {
            results.failed.push({
                candidateId: id,
                error: outcome.error,
                missingFields: outcome.missingFields || [],
            });
        } else if (outcome.alreadyProcessed) {
            results.alreadyProcessed.push({
                candidateId: id,
                status: outcome.candidate.status,
                subscriptionId: outcome.subscription?._id || null,
            });
        } else if (outcome.merged) {
            results.merged.push({
                candidateId: id,
                candidate: outcome.candidate,
                subscription: outcome.subscription,
            });
        } else {
            results.approved.push({
                candidateId: id,
                candidate: outcome.candidate,
                subscription: outcome.subscription,
            });
        }
    }

    return results;
};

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

// ... keep legacy saveEmailSubscriptions for backward compat if needed, or deprecate
export const saveEmailSubscriptions = async (parsedEmails, userId) => {
    // Redirect to new logic if it looks like new data structure
    if (parsedEmails.length > 0 && parsedEmails[0].vendorName) {
        return await saveCandidates(parsedEmails, userId);
    }
    // Fallback for old structure (omitted for brevity, or kept as is)
    return { saved: 0, message: 'Legacy format not supported in V2' };
};

export { mapToSubscription, findExisting };

export class CandidateReviewError extends Error {
    constructor(status, message, details = {}) {
        super(message);
        this.status = status;
        this.details = details;
    }
}

const CANDIDATE_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'MERGED'];
const validId = (id) => typeof id === 'string' && /^[a-f0-9]{24}$/i.test(id);

const publicCandidate = (candidate) => ({
    id: String(candidate._id),
    vendorName: candidate.vendorName,
    confidenceScore: candidate.confidenceScore,
    signals: candidate.signals || [],
    extractedData: {
        amount: candidate.extractedData?.amount,
        currency: candidate.extractedData?.currency,
        billingCycle: candidate.extractedData?.billingCycle,
        renewalDate: candidate.extractedData?.renewalDate,
    },
    metadata: {
        originalSender: candidate.metadata?.originalSender,
        originalSubject: candidate.metadata?.originalSubject,
        emailTimestamp: candidate.metadata?.emailTimestamp,
    },
    status: candidate.status,
});

export const listCandidates = async (userId, status = 'PENDING') => {
    if (!CANDIDATE_STATUSES.includes(status)) {
        throw new CandidateReviewError(400, 'Invalid candidate status.');
    }
    const candidates = await SubscriptionCandidate.find({ userId, status })
        .sort({ createdAt: -1 }).lean();
    return candidates.map(publicCandidate);
};

const getCandidate = async (userId, id) => {
    if (!validId(id)) throw new CandidateReviewError(400, 'Invalid candidate ID.');
    const candidate = await SubscriptionCandidate.findOne({ _id: id, userId }).lean();
    if (!candidate) throw new CandidateReviewError(404, 'Candidate not found.');
    return candidate;
};

const subscriptionFields = (candidate, overrides = {}) => {
    const data = candidate.extractedData || {};
    const name = String(overrides.name ?? candidate.vendorName ?? '').trim();
    const rawAmount = overrides.amount ?? data.amount;
    const rawDate = overrides.renewalDate ?? data.renewalDate;
    const missingFields = [];
    if (rawAmount === null || rawAmount === undefined || String(rawAmount).trim() === '' ||
        !Number.isFinite(Number(rawAmount)) || Number(rawAmount) < 0) missingFields.push('amount');
    const renewalDate = rawDate ? new Date(rawDate) : null;
    if (!renewalDate || Number.isNaN(renewalDate.getTime())) missingFields.push('renewalDate');
    if (missingFields.length) {
        throw new CandidateReviewError(400, 'Confirm the missing or invalid fields.', { missingFields });
    }
    const currency = String(overrides.currency ?? data.currency ?? 'USD').trim().toUpperCase();
    const billingCycle = String(overrides.billingCycle ?? data.billingCycle ?? 'monthly').toLowerCase();
    const category = String(overrides.category ?? SUBSCRIPTION_CATEGORIES.OTHER).toLowerCase();
    if (!name || name.length > 120 || !/^[A-Z]{3}$/.test(currency) ||
        !Object.values(BILLING_CYCLES).includes(billingCycle) ||
        !Object.values(SUBSCRIPTION_CATEGORIES).includes(category)) {
        throw new CandidateReviewError(400, 'Invalid subscription details.');
    }
    return {
        name, amount: Number(rawAmount), currency, billingCycle, category, renewalDate,
        source: SUBSCRIPTION_SOURCES.GMAIL, status: SUBSCRIPTION_STATUS.ACTIVE,
    };
};

const completedCandidate = async (userId, candidate) => {
    if (candidate.status === 'REJECTED') {
        throw new CandidateReviewError(409, 'This candidate was rejected.');
    }
    if (!candidate.subscriptionId ||
        !await Subscription.exists({ _id: candidate.subscriptionId, userId })) {
        throw new CandidateReviewError(409, 'Approval is still processing. Retry shortly.');
    }
    return publicCandidate(candidate);
};

export const approveCandidate = async (userId, id, overrides = {}) => {
    const candidate = await getCandidate(userId, id);
    if (candidate.status !== 'PENDING') return completedCandidate(userId, candidate);
    const fields = subscriptionFields(candidate, overrides);
    const existing = await findExisting(userId, fields.name, fields.amount, fields.currency);
    const ownExisting = existing && String(existing.sourceCandidateId) === id;
    const subscriptionId = existing?._id || createHash('sha256')
        .update(JSON.stringify([userId, fields.name.toLowerCase(), fields.amount, fields.currency]))
        .digest('hex').slice(0, 24);
    const status = existing && !ownExisting ? 'MERGED' : 'APPROVED';
    const claimed = await SubscriptionCandidate.findOneAndUpdate(
        { _id: id, userId, status: 'PENDING' },
        { $set: { status, subscriptionId } },
        { new: true, runValidators: true }
    ).lean();
    if (!claimed) {
        const latest = await getCandidate(userId, id);
        return completedCandidate(userId, latest);
    }
    if (existing) return publicCandidate(claimed);
    try {
        let subscription;
        try {
            subscription = await Subscription.findOneAndUpdate(
                { _id: subscriptionId, userId },
                { $setOnInsert: { ...fields, userId, sourceCandidateId: id } },
                { upsert: true, new: true, runValidators: true }
            );
        } catch (error) {
            if (error.code !== 11000) throw error;
            subscription = await Subscription.findOne({ _id: subscriptionId, userId });
            if (!subscription) throw error;
        }
        if (String(subscription.sourceCandidateId) !== id) {
            const merged = await SubscriptionCandidate.findOneAndUpdate(
                { _id: id, userId, status: 'APPROVED' },
                { $set: { status: 'MERGED' } }, { new: true }
            ).lean();
            return publicCandidate(merged || claimed);
        }
        return publicCandidate(claimed);
    } catch (error) {
        await SubscriptionCandidate.updateOne(
            { _id: id, userId, status: 'APPROVED', subscriptionId },
            { $set: { status: 'PENDING' }, $unset: { subscriptionId: 1 } }
        );
        throw error;
    }
};

export const rejectCandidate = async (userId, id) => {
    const candidate = await getCandidate(userId, id);
    if (candidate.status === 'REJECTED') return publicCandidate(candidate);
    if (candidate.status !== 'PENDING') {
        throw new CandidateReviewError(409, 'Only pending candidates can be rejected.');
    }
    const rejected = await SubscriptionCandidate.findOneAndUpdate(
        { _id: id, userId, status: 'PENDING' },
        { $set: { status: 'REJECTED' } }, { new: true }
    ).lean();
    if (!rejected) throw new CandidateReviewError(409, 'Candidate status changed. Refresh and retry.');
    return publicCandidate(rejected);
};
