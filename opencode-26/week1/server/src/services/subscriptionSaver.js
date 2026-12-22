import { Subscription } from '../models/Subscription.js';
import { SubscriptionCandidate } from '../models/SubscriptionCandidate.js';
import { createHash } from 'crypto';
import {
    BILLING_CYCLES,
    SUBSCRIPTION_SOURCES,
    SUBSCRIPTION_STATUS,
    SUBSCRIPTION_CATEGORIES,
} from '../constants/subscription.constants.js';

/**
 * Subscription Saver Service
 * Converts parsed email data into subscription records with deduplication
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

/**
 * Map parsed email to subscription schema
 * @param {Object} parsedEmail - Parsed email data
 * @param {string} userId - User ID
 */
const mapToSubscription = (parsedEmail, userId) => {
    // ... (Legacy support, though typically we use saveCandidates now)
    const {
        vendorName, // Updated key
        extractedData
    } = parsedEmail;

    // Normalize new vs old format
    const name = vendorName || parsedEmail.serviceName;
    const data = extractedData || parsedEmail;

    if (!name) return null;

    const {
        billingCycle,
        amount,
        currency,
        transactionTypes,
        renewalDate
    } = data;

    // Determine billing cycle
    let cycle = BILLING_CYCLES.MONTHLY;
    if (billingCycle === 'yearly') cycle = BILLING_CYCLES.YEARLY;
    else if (billingCycle === 'weekly') cycle = BILLING_CYCLES.WEEKLY;

    const isTrial = transactionTypes?.includes('trial') || false;
    const category = SERVICE_CATEGORIES[name] || SUBSCRIPTION_CATEGORIES.OTHER;

    return {
        userId,
        name: name,
        amount: amount || 0,
        currency: currency || 'USD',
        billingCycle: cycle,
        category,
        renewalDate: renewalDate || new Date(),
        isTrial,
        source: SUBSCRIPTION_SOURCES.GMAIL,
        status: SUBSCRIPTION_STATUS.ACTIVE,
    };
};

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

    return await Subscription.findOne(query);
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
            if (!email.parsed || !email.vendorName) {
                results.errors++;
                continue;
            }

            if (email.confidenceScore < CONFIDENCE_THRESHOLD) {
                results.lowConfidence++;
                continue;
            }

            // 2. Exact Deduplication (Has this specific email message been processed?)
            const exists = await SubscriptionCandidate.findOne({ userId, messageId: email.messageId });
            if (exists) {
                results.skipped++;
                results.details.push({ vendor: email.vendorName, status: 'EXISTS_MSG' });
                continue;
            }

            // 3. functional Deduplication (Does user already have this Active subscription?)
            const existingSub = await findExisting(userId, email.vendorName, email.extractedData?.amount);
            if (existingSub) {
                // We might still want to save it as a candidate but mark it or just skip
                // For now, let's skip to avoid spamming candidates for known subs
                results.skipped++;
                results.details.push({ vendor: email.vendorName, status: 'EXISTS_SUB' });
                continue;
            }

            // 4. Create Candidate
            const dedupeHash = createHash('sha256')
                .update(`${userId}:${email.messageId}:${email.vendorName}`)
                .digest('hex');

            await SubscriptionCandidate.create({
                userId,
                messageId: email.messageId,
                vendorName: email.vendorName,
                rawVendor: email.rawVendor,
                vendorIcon: email.vendorIcon,
                confidenceScore: email.confidenceScore,
                dedupeHash,
                extractedData: email.extractedData,
                status: 'PENDING',
                signals: email.signals,
                metadata: {
                    originalSubject: email.originalSubject,
                    originalSender: email.originalSender,
                    emailTimestamp: email.emailTimestamp
                }
            });

            results.saved++;
            results.details.push({ vendor: email.vendorName, status: 'SAVED' });

        } catch (error) {
            console.error('Error saving candidate:', error);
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
