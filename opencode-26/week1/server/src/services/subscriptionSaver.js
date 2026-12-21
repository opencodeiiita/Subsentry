import mongoose from 'mongoose';
import { createHash } from 'crypto';
import { Subscription } from '../models/Subscription.js';
import { SubscriptionCandidate } from '../models/SubscriptionCandidate.js';
import {
    BILLING_CYCLES,
    SUBSCRIPTION_SOURCES,
    SUBSCRIPTION_STATUS,
    SUBSCRIPTION_CATEGORIES,
    DEFAULT_CURRENCY,
} from '../constants/subscription.constants.js';

/**
 * Subscription Saver Service
 * Converts parsed email data into reviewable candidates and approved subscription records.
 */

const VALID_CANDIDATE_STATUSES = new Set(['PENDING', 'APPROVED', 'REJECTED', 'MERGED']);
const VALID_BILLING_CYCLES = new Set(Object.values(BILLING_CYCLES));
const VALID_CATEGORIES = new Set(Object.values(SUBSCRIPTION_CATEGORIES));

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

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const mapToSubscription = (parsedEmail, userId) => {
    const { vendorName, extractedData } = parsedEmail;
    const name = vendorName || parsedEmail.serviceName;
    const data = extractedData || parsedEmail;

    if (!name) return null;

    const { billingCycle, amount, currency, transactionTypes, renewalDate } = data;

    let cycle = BILLING_CYCLES.MONTHLY;
    if (billingCycle === 'yearly') cycle = BILLING_CYCLES.YEARLY;
    else if (billingCycle === 'weekly') cycle = BILLING_CYCLES.WEEKLY;

    const isTrial = transactionTypes?.includes('trial') || false;
    const category = SERVICE_CATEGORIES[name] || SUBSCRIPTION_CATEGORIES.OTHER;

    return {
        userId,
        name,
        amount: amount || 0,
        currency: currency || DEFAULT_CURRENCY,
        billingCycle: cycle,
        category,
        renewalDate: renewalDate || new Date(),
        isTrial,
        source: SUBSCRIPTION_SOURCES.GMAIL,
        status: SUBSCRIPTION_STATUS.ACTIVE,
    };
};

/**
 * Check if an active or paused subscription already exists (deduplication).
 */
const findExisting = async (userId, name, amount = null) => {
    const trimmed = String(name || '').trim();
    if (!trimmed) return null;

    const query = {
        userId,
        status: { $ne: SUBSCRIPTION_STATUS.CANCELLED },
        name: { $regex: new RegExp(`^${escapeRegex(trimmed)}$`, 'i') },
    };

    if (amount !== null && amount !== undefined && amount > 0) {
        query.amount = amount;
    }

    return Subscription.findOne(query);
};

/**
 * Persist parsed emails as PENDING SubscriptionCandidates.
 * Never turns candidates into active Subscriptions without explicit user approval,
 * and never resets REJECTED candidates back to PENDING on re-scan.
 */
export const saveCandidates = async (parsedEmails, userId) => {
    const results = {
        saved: 0,
        skipped: 0,
        errors: 0,
        lowConfidence: 0,
        details: [],
    };

    const CONFIDENCE_THRESHOLD = 40;

    for (const email of parsedEmails) {
        try {
            if (!email.parsed || !email.vendorName) {
                results.errors++;
                continue;
            }

            if (email.confidenceScore < CONFIDENCE_THRESHOLD) {
                results.lowConfidence++;
                continue;
            }

            // Preserve prior candidate decisions (including REJECTED) for this messageId.
            const exists = await SubscriptionCandidate.findOne({
                userId,
                messageId: email.messageId,
            }).lean();

            if (exists) {
                results.skipped++;
                results.details.push({
                    vendor: email.vendorName,
                    status: exists.status === 'REJECTED' ? 'REJECTED_MSG' : 'EXISTS_MSG',
                });
                continue;
            }

            const existingSub = await findExisting(
                userId,
                email.vendorName,
                email.extractedData?.amount
            );
            if (existingSub) {
                results.skipped++;
                results.details.push({ vendor: email.vendorName, status: 'EXISTS_SUB' });
                continue;
            }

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
                    emailTimestamp: email.emailTimestamp,
                },
            });

            results.saved++;
            results.details.push({ vendor: email.vendorName, status: 'SAVED' });
        } catch (error) {
            if (error?.code === 11000) {
                results.skipped++;
                continue;
            }
            console.error('Error saving candidate:', error);
            results.errors++;
        }
    }

    return results;
};

/**
 * List candidates for review without exposing raw email bodies.
 */
export const listCandidatesForUser = async (userId, status = 'PENDING') => {
    const normalized = String(status || 'PENDING').toUpperCase();
    if (normalized !== 'ALL' && !VALID_CANDIDATE_STATUSES.has(normalized)) {
        return { invalidStatus: true };
    }

    const filter = normalized === 'ALL' ? { userId } : { userId, status: normalized };

    const candidates = await SubscriptionCandidate.find(filter)
        .select(
            '_id userId messageId vendorName rawVendor vendorIcon confidenceScore signals extractedData status metadata createdAt updatedAt'
        )
        .sort({ confidenceScore: -1, createdAt: -1 })
        .lean();

    const sanitized = candidates.map((candidate) => ({
        ...candidate,
        metadata: {
            originalSubject: candidate.metadata?.originalSubject ?? null,
            originalSender: candidate.metadata?.originalSender ?? null,
            emailTimestamp: candidate.metadata?.emailTimestamp ?? null,
        },
    }));

    return { candidates: sanitized };
};

function parseApprovalFields(candidate, overrides = {}) {
    const rawName = overrides.name !== undefined ? overrides.name : candidate.vendorName;
    const name = typeof rawName === 'string' ? rawName.trim() : '';

    const rawAmount =
        overrides.amount !== undefined ? overrides.amount : candidate.extractedData?.amount;
    const hasAmount =
        rawAmount !== null && rawAmount !== undefined && String(rawAmount).trim() !== '';
    const amount = hasAmount ? Number(rawAmount) : Number.NaN;

    const rawRenewalDate =
        overrides.renewalDate !== undefined
            ? overrides.renewalDate
            : candidate.extractedData?.renewalDate;
    const renewalDate =
        rawRenewalDate !== null &&
        rawRenewalDate !== undefined &&
        String(rawRenewalDate).trim() !== ''
            ? new Date(rawRenewalDate)
            : null;

    const missingFields = [];
    if (!name) missingFields.push('name');
    if (!Number.isFinite(amount) || amount < 0) missingFields.push('amount');
    if (!renewalDate || Number.isNaN(renewalDate.getTime())) missingFields.push('renewalDate');

    if (missingFields.length > 0) {
        return {
            validationError: true,
            missingFields,
            message: `Missing or invalid required fields: ${missingFields.join(', ')}`,
        };
    }

    const currency = String(
        overrides.currency || candidate.extractedData?.currency || DEFAULT_CURRENCY
    )
        .trim()
        .toUpperCase();

    const billingCycle = String(
        overrides.billingCycle || candidate.extractedData?.billingCycle || BILLING_CYCLES.MONTHLY
    )
        .trim()
        .toLowerCase();

    if (!VALID_BILLING_CYCLES.has(billingCycle)) {
        return {
            validationError: true,
            missingFields: ['billingCycle'],
            message: `Invalid billingCycle: ${billingCycle}`,
        };
    }

    const category = String(
        overrides.category || SERVICE_CATEGORIES[name] || SUBSCRIPTION_CATEGORIES.OTHER
    )
        .trim()
        .toLowerCase();

    if (!VALID_CATEGORIES.has(category)) {
        return {
            validationError: true,
            missingFields: ['category'],
            message: `Invalid category: ${category}`,
        };
    }

    const isTrial = Boolean(candidate.extractedData?.transactionType?.includes('trial'));

    return {
        data: {
            name,
            amount,
            currency,
            billingCycle,
            category,
            renewalDate,
            isTrial,
        },
    };
}

/**
 * Approve one candidate idempotently, creating an active Subscription or
 * marking it MERGED if an existing matching subscription already exists.
 */
export const approveCandidate = async (candidateId, userId, overrides = {}) => {
    if (!mongoose.isValidObjectId(candidateId)) {
        return { invalidId: true };
    }

    const candidate = await SubscriptionCandidate.findOne({ _id: candidateId, userId });
    if (!candidate) {
        return { notFound: true };
    }

    if (candidate.status === 'APPROVED' || candidate.status === 'MERGED') {
        const existingSub = await findExisting(
            userId,
            candidate.vendorName,
            candidate.extractedData?.amount ?? null
        );
        return {
            status: candidate.status,
            idempotent: true,
            candidate: candidate.toObject(),
            subscription: existingSub ? existingSub.toObject() : null,
        };
    }

    if (candidate.status === 'REJECTED') {
        return { rejectedConflict: true };
    }

    const parsed = parseApprovalFields(candidate, overrides);
    if (parsed.validationError) {
        return parsed;
    }

    const { data } = parsed;
    const existingSub = await findExisting(userId, data.name, data.amount);
    const targetStatus = existingSub ? 'MERGED' : 'APPROVED';

    // Atomic state transition protects against concurrent double-click approvals.
    const claimed = await SubscriptionCandidate.findOneAndUpdate(
        { _id: candidateId, userId, status: 'PENDING' },
        {
            $set: {
                vendorName: data.name,
                status: targetStatus,
                extractedData: {
                    ...(candidate.extractedData || {}),
                    amount: data.amount,
                    currency: data.currency,
                    billingCycle: data.billingCycle,
                    renewalDate: data.renewalDate,
                },
            },
        },
        { new: true }
    );

    if (!claimed) {
        const latest = await SubscriptionCandidate.findOne({ _id: candidateId, userId }).lean();
        if (!latest) return { notFound: true };
        if (latest.status === 'REJECTED') return { rejectedConflict: true };
        const matched = await findExisting(
            userId,
            latest.vendorName,
            latest.extractedData?.amount ?? null
        );
        return {
            status: latest.status,
            idempotent: true,
            candidate: latest,
            subscription: matched ? matched.toObject() : null,
        };
    }

    let subscription = existingSub;
    if (!subscription) {
        subscription = await Subscription.create({
            userId,
            name: data.name,
            amount: data.amount,
            currency: data.currency,
            billingCycle: data.billingCycle,
            category: data.category,
            renewalDate: data.renewalDate,
            isTrial: data.isTrial,
            source: SUBSCRIPTION_SOURCES.GMAIL,
            status: SUBSCRIPTION_STATUS.ACTIVE,
        });
    }

    return {
        status: targetStatus,
        idempotent: false,
        candidate: claimed.toObject(),
        subscription: subscription.toObject(),
    };
};

/**
 * Mark a candidate as REJECTED so it never resurfaces as PENDING on re-scans.
 */
export const rejectCandidate = async (candidateId, userId) => {
    if (!mongoose.isValidObjectId(candidateId)) {
        return { invalidId: true };
    }

    const candidate = await SubscriptionCandidate.findOne({ _id: candidateId, userId });
    if (!candidate) {
        return { notFound: true };
    }

    if (candidate.status === 'APPROVED' || candidate.status === 'MERGED') {
        return { alreadyApproved: true };
    }

    if (candidate.status !== 'REJECTED') {
        candidate.status = 'REJECTED';
        await candidate.save();
    }

    return { candidate: candidate.toObject() };
};

/**
 * Approve multiple candidates in a single batch, returning per-item outcomes.
 */
export const batchApproveCandidates = async (candidateIds, userId, overridesById = {}) => {
    const uniqueIds = [...new Set(candidateIds.map(String))];
    const summary = {
        approved: 0,
        merged: 0,
        idempotent: 0,
        failed: 0,
        results: [],
    };

    for (const id of uniqueIds) {
        const outcome = await approveCandidate(id, userId, overridesById?.[id] || {});
        if (outcome.invalidId || outcome.notFound || outcome.rejectedConflict || outcome.validationError) {
            summary.failed++;
            summary.results.push({
                candidateId: id,
                ok: false,
                error: outcome.message || (outcome.notFound ? 'Candidate not found' : 'Cannot approve candidate'),
                missingFields: outcome.missingFields || undefined,
            });
            continue;
        }

        if (outcome.idempotent) summary.idempotent++;
        else if (outcome.status === 'MERGED') summary.merged++;
        else summary.approved++;

        summary.results.push({
            candidateId: id,
            ok: true,
            status: outcome.status,
            idempotent: Boolean(outcome.idempotent),
            subscriptionId: outcome.subscription?._id || null,
        });
    }

    return summary;
};

export const saveEmailSubscriptions = async (parsedEmails, userId) => {
    if (parsedEmails.length > 0 && parsedEmails[0].vendorName) {
        return saveCandidates(parsedEmails, userId);
    }
    return { saved: 0, message: 'Legacy format not supported in V2' };
};

export { mapToSubscription, findExisting };
