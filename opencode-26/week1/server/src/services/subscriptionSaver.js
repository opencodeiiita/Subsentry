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
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const findExisting = async (userId, name, amount = null) => {
    const query = {
        userId,
        name: { $regex: new RegExp(`^${escapeRegex(name.trim())}$`, 'i') },
    };

    if (amount !== null && amount !== undefined && Number(amount) > 0) {
        query.amount = Number(amount);
    }

    return await Subscription.findOne(query);
};

const VALID_BILLING_CYCLES = Object.values(BILLING_CYCLES);
const VALID_CATEGORIES = Object.values(SUBSCRIPTION_CATEGORIES);

const normalizeBillingCycle = (cycle) => {
    if (!cycle || typeof cycle !== 'string') return BILLING_CYCLES.MONTHLY;
    const lowered = cycle.trim().toLowerCase();
    return VALID_BILLING_CYCLES.includes(lowered) ? lowered : BILLING_CYCLES.MONTHLY;
};

const normalizeCategory = (category, vendorName) => {
    if (category && typeof category === 'string') {
        const lowered = category.trim().toLowerCase();
        if (VALID_CATEGORIES.includes(lowered)) return lowered;
    }
    return SERVICE_CATEGORIES[vendorName] || SUBSCRIPTION_CATEGORIES.OTHER;
};

/**
 * Approve a single PENDING SubscriptionCandidate idempotently.
 * Creates a Subscription only when approved and no matching existing
 * Subscription is found (otherwise marks the candidate MERGED).
 */
export const approveCandidate = async (candidateId, userId, overrides = {}) => {
    const existingCandidate = await SubscriptionCandidate.findOne({ _id: candidateId, userId });

    if (!existingCandidate) {
        return { ok: false, statusCode: 404, error: 'Candidate not found' };
    }

    // Idempotent return if already approved or merged
    if (existingCandidate.status === 'APPROVED' || existingCandidate.status === 'MERGED') {
        return {
            ok: true,
            statusCode: 200,
            alreadyProcessed: true,
            status: existingCandidate.status,
            candidate: existingCandidate,
        };
    }

    if (existingCandidate.status === 'REJECTED') {
        return {
            ok: false,
            statusCode: 409,
            error: 'Rejected candidates cannot be approved',
        };
    }

    const extracted = existingCandidate.extractedData || {};
    const name = (overrides.name ?? existingCandidate.vendorName ?? '').toString().trim();
    const rawAmount = overrides.amount !== undefined && overrides.amount !== ''
        ? Number(overrides.amount)
        : extracted.amount !== undefined && extracted.amount !== null
            ? Number(extracted.amount)
            : NaN;

    const rawRenewalDate = overrides.renewalDate !== undefined && overrides.renewalDate !== ''
        ? overrides.renewalDate
        : extracted.renewalDate;
    const parsedRenewalDate = rawRenewalDate ? new Date(rawRenewalDate) : null;

    const missingFields = [];
    if (!name) missingFields.push('name');
    if (Number.isNaN(rawAmount) || !Number.isFinite(rawAmount) || rawAmount < 0) {
        missingFields.push('amount');
    }
    if (!parsedRenewalDate || Number.isNaN(parsedRenewalDate.getTime())) {
        missingFields.push('renewalDate');
    }

    if (missingFields.length > 0) {
        return {
            ok: false,
            statusCode: 400,
            error: `Missing or invalid required fields: ${missingFields.join(', ')}`,
            missingFields,
        };
    }

    const currency = (overrides.currency ?? extracted.currency ?? 'USD')
        .toString()
        .trim()
        .toUpperCase() || 'USD';
    const billingCycle = normalizeBillingCycle(overrides.billingCycle ?? extracted.billingCycle);
    const category = normalizeCategory(overrides.category, name);

    // Check for duplicate active subscription before creating a new row
    const duplicate = await findExisting(userId, name, rawAmount);
    const nextStatus = duplicate ? 'MERGED' : 'APPROVED';

    // Atomic state guard: only one concurrent request can transition PENDING -> APPROVED/MERGED
    const updatedCandidate = await SubscriptionCandidate.findOneAndUpdate(
        { _id: candidateId, userId, status: 'PENDING' },
        {
            $set: {
                status: nextStatus,
                vendorName: name,
                'extractedData.amount': rawAmount,
                'extractedData.currency': currency,
                'extractedData.billingCycle': billingCycle,
                'extractedData.renewalDate': parsedRenewalDate,
            },
        },
        { new: true }
    );

    if (!updatedCandidate) {
        const fresh = await SubscriptionCandidate.findOne({ _id: candidateId, userId });
        return {
            ok: true,
            statusCode: 200,
            alreadyProcessed: true,
            status: fresh?.status || 'APPROVED',
            candidate: fresh,
        };
    }

    if (duplicate) {
        return {
            ok: true,
            statusCode: 200,
            merged: true,
            status: 'MERGED',
            candidate: updatedCandidate,
            subscription: duplicate,
        };
    }

    const subscription = await Subscription.create({
        userId,
        name,
        amount: rawAmount,
        currency,
        billingCycle,
        category,
        renewalDate: parsedRenewalDate,
        isTrial: Boolean(extracted.transactionType?.includes('trial')),
        source: SUBSCRIPTION_SOURCES.GMAIL,
        status: SUBSCRIPTION_STATUS.ACTIVE,
    });

    return {
        ok: true,
        statusCode: 200,
        created: true,
        status: 'APPROVED',
        candidate: updatedCandidate,
        subscription,
    };
};

/**
 * Reject a SubscriptionCandidate so it does not reappear on future scans.
 */
export const rejectCandidate = async (candidateId, userId) => {
    const candidate = await SubscriptionCandidate.findOne({ _id: candidateId, userId });
    if (!candidate) {
        return { ok: false, statusCode: 404, error: 'Candidate not found' };
    }

    if (candidate.status === 'REJECTED') {
        return { ok: true, statusCode: 200, alreadyProcessed: true, candidate };
    }

    if (candidate.status === 'APPROVED' || candidate.status === 'MERGED') {
        return {
            ok: false,
            statusCode: 409,
            error: `Cannot reject a candidate with status ${candidate.status}`,
        };
    }

    const updated = await SubscriptionCandidate.findOneAndUpdate(
        { _id: candidateId, userId, status: 'PENDING' },
        { $set: { status: 'REJECTED' } },
        { new: true }
    );

    return {
        ok: true,
        statusCode: 200,
        candidate: updated || candidate,
    };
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
