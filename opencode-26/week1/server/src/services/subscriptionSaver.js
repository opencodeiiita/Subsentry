import { Subscription } from '../models/Subscription.js';
import { SubscriptionCandidate } from '../models/SubscriptionCandidate.js';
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

const escapeRegExp = (value = '') => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Check if subscription already exists (deduplication)
 */
const findExisting = async (userId, name, amount = null) => {
    const query = {
        userId,
        name: { $regex: new RegExp(`^${escapeRegExp(name)}$`, 'i') },
    };

    if (amount !== null && amount > 0) {
        query.amount = amount;
    }

    return await Subscription.findOne(query);
};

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
