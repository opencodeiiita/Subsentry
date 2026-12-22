import { Subscription } from '../models/Subscription.js';
import { SubscriptionCandidate } from '../models/SubscriptionCandidate.js';
import { SUBSCRIPTION_SOURCES, SUBSCRIPTION_STATUS } from '../constants/subscription.constants.js';
import { validateSubscriptionInput } from '../validators/subscription.validator.js';

const OVERRIDE_FIELDS = new Set(['name', 'amount', 'currency', 'billingCycle', 'category', 'renewalDate']);
const CANDIDATE_FIELDS = [
    '_id', 'vendorName', 'rawVendor', 'vendorIcon', 'confidenceScore',
    'extractedData', 'status', 'signals', 'createdAt', 'updatedAt',
].join(' ');

const result = (status, body) => ({ status, body });
const isCandidateId = (value) => typeof value === 'string' && /^[a-f\d]{24}$/i.test(value);

function isPlainObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function escapeRegex(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizedNamePattern(value) {
    const normalizedName = value.trim().replace(/\s+/g, ' ');
    return normalizedName.split(' ').map(escapeRegex).join('\\s+');
}

/**
 * A likely duplicate must match the trimmed, whitespace-normalized name,
 * amount, currency and billing cycle. Regex metacharacters in names are
 * escaped; only whitespace runs are flexible. Active and paused plans count,
 * while cancelled plans may be re-added. The stored/displayed name is untouched.
 */
async function findMatchingSubscription(userId, subscription) {
    return Subscription.findOne({
        userId,
        name: { $regex: `^\\s*${normalizedNamePattern(subscription.name)}\\s*$`, $options: 'i' },
        amount: subscription.amount,
        currency: subscription.currency,
        billingCycle: subscription.billingCycle,
        status: { $in: [SUBSCRIPTION_STATUS.ACTIVE, SUBSCRIPTION_STATUS.PAUSED] },
    }).select('_id name amount currency billingCycle category renewalDate status source').lean();
}

export async function approveCandidateForUser(userId, candidateId, overrides = {}) {
    if (!isCandidateId(candidateId)) {
        return result(400, { success: false, error: 'Invalid candidate ID' });
    }
    if (!isPlainObject(overrides)) {
        return result(400, { success: false, error: 'Overrides must be an object' });
    }
    const unknownFields = Object.keys(overrides).filter((field) => !OVERRIDE_FIELDS.has(field));
    if (unknownFields.length) {
        return result(400, { success: false, error: `Unknown override field: ${unknownFields[0]}` });
    }

    const candidate = await SubscriptionCandidate.findOne({ _id: candidateId, userId });
    if (!candidate) return result(404, { success: false, error: 'Candidate not found' });
    const linkedSubscriptionFields = '_id name amount currency billingCycle category renewalDate status source';
    if (candidate.status === 'APPROVED') {
        const subscription = await Subscription.findOne({ userId, sourceCandidateId: candidate._id })
            .select(linkedSubscriptionFields).lean();
        if (subscription) return result(200, { success: true, outcome: 'APPROVED', candidateId: candidate.id, subscription });
    }
    if (!['PENDING', 'PROCESSING'].includes(candidate.status)) {
        return result(409, { success: false, error: `Only pending candidates can be approved (current status: ${candidate.status})` });
    }

    const priorLinkedSubscription = await Subscription.findOne({ userId, sourceCandidateId: candidateId })
        .select(linkedSubscriptionFields).lean();
    if (priorLinkedSubscription) {
        if (candidate.status === 'PENDING') {
            const claimed = await SubscriptionCandidate.findOneAndUpdate(
                { _id: candidateId, userId, status: 'PENDING' },
                { $set: { status: 'PROCESSING' } },
                { new: true }
            );
            if (!claimed) {
                const current = await SubscriptionCandidate.findOne({ _id: candidateId, userId }).select('status').lean();
                if (!['PROCESSING', 'APPROVED'].includes(current?.status)) {
                    return result(409, { success: false, error: `Candidate is no longer pending (current status: ${current?.status ?? 'unknown'})` });
                }
            }
        }
        const finalized = await SubscriptionCandidate.updateOne(
            { _id: candidateId, userId, status: 'PROCESSING' }, { $set: { status: 'APPROVED' } }
        );
        if (finalized.modifiedCount !== 1) {
            const current = await SubscriptionCandidate.findOne({ _id: candidateId, userId }).select('status').lean();
            if (current?.status !== 'APPROVED') return result(409, { success: false, error: 'Candidate could not be finalized' });
        }
        return result(200, { success: true, outcome: 'APPROVED', candidateId, subscription: priorLinkedSubscription });
    }

    const extracted = candidate.extractedData?.toObject?.() || candidate.extractedData || {};
    const validation = validateSubscriptionInput({
        name: overrides.name ?? candidate.vendorName,
        amount: overrides.amount ?? extracted.amount,
        currency: overrides.currency ?? extracted.currency,
        billingCycle: overrides.billingCycle ?? extracted.billingCycle,
        category: overrides.category,
        renewalDate: overrides.renewalDate ?? extracted.renewalDate,
        source: SUBSCRIPTION_SOURCES.GMAIL,
        status: SUBSCRIPTION_STATUS.ACTIVE,
    });
    if (!validation.valid) {
        return result(400, {
            success: false,
            error: 'Candidate data is incomplete or invalid',
            fields: validation.errors.map(({ field, message }) => ({ field, message })),
        });
    }

    const claimed = await SubscriptionCandidate.findOneAndUpdate(
        { _id: candidateId, userId, status: 'PENDING' },
        { $set: { status: 'PROCESSING' } },
        { new: true }
    );
    if (!claimed && candidate.status === 'PENDING') {
        const current = await SubscriptionCandidate.findOne({ _id: candidateId, userId }).select('status').lean();
        if (current?.status !== 'PROCESSING') {
            return result(409, { success: false, error: `Candidate is no longer pending (current status: ${current?.status ?? 'unknown'})` });
        }
    }

    // A previous attempt may have created the subscription and failed before
    // it could persist the final candidate status.
    const linkedSubscription = await Subscription.findOne({ userId, sourceCandidateId: candidateId })
        .select(linkedSubscriptionFields).lean();
    if (linkedSubscription) {
        const finalized = await SubscriptionCandidate.updateOne(
            { _id: candidateId, userId, status: 'PROCESSING' }, { $set: { status: 'APPROVED' } }
        );
        if (finalized.modifiedCount !== 1) {
            const current = await SubscriptionCandidate.findOne({ _id: candidateId, userId }).select('status').lean();
            if (current?.status !== 'APPROVED') return result(409, { success: false, error: 'Candidate could not be finalized' });
        }
        return result(200, { success: true, outcome: 'APPROVED', candidateId, subscription: linkedSubscription });
    }

    const matchingSubscription = await findMatchingSubscription(userId, validation.data);
    if (matchingSubscription) {
        // Another concurrent request for this candidate may have created its
        // linked subscription after the recovery lookup above.
        const ownLinkedSubscription = await Subscription.findOne({ userId, sourceCandidateId: candidateId })
            .select(linkedSubscriptionFields).lean();
        if (ownLinkedSubscription) {
            const finalized = await SubscriptionCandidate.updateOne(
                { _id: candidateId, userId, status: 'PROCESSING' }, { $set: { status: 'APPROVED' } }
            );
            if (finalized.modifiedCount !== 1) {
                const current = await SubscriptionCandidate.findOne({ _id: candidateId, userId }).select('status').lean();
                if (current?.status !== 'APPROVED') return result(409, { success: false, error: 'Candidate could not be finalized' });
            }
            return result(200, { success: true, outcome: 'APPROVED', candidateId, subscription: ownLinkedSubscription });
        }
        const finalized = await SubscriptionCandidate.updateOne(
            { _id: candidateId, userId, status: 'PROCESSING' }, { $set: { status: 'MERGED' } }
        );
        if (finalized.modifiedCount !== 1) return result(409, { success: false, error: 'Candidate could not be finalized' });
        return result(200, {
            success: true,
            outcome: 'MERGED',
            candidateId: candidate.id,
            subscription: {
                _id: matchingSubscription._id,
                name: matchingSubscription.name,
                amount: matchingSubscription.amount,
                currency: matchingSubscription.currency,
                billingCycle: matchingSubscription.billingCycle,
                category: matchingSubscription.category,
                renewalDate: matchingSubscription.renewalDate,
                status: matchingSubscription.status,
                source: matchingSubscription.source,
            },
        });
    }

    let subscription;
    let created = false;
    try {
        subscription = await Subscription.create({ userId, sourceCandidateId: candidateId, ...validation.data });
        created = true;
    } catch (error) {
        if (error?.code !== 11000) throw error;
        subscription = await Subscription.findOne({ userId, sourceCandidateId: candidateId })
            .select(linkedSubscriptionFields).lean();
        if (!subscription) throw error;
    }
    const finalized = await SubscriptionCandidate.updateOne(
        { _id: candidateId, userId, status: 'PROCESSING' }, { $set: { status: 'APPROVED' } }
    );
    if (finalized.modifiedCount !== 1) {
        const current = await SubscriptionCandidate.findOne({ _id: candidateId, userId }).select('status').lean();
        if (current?.status !== 'APPROVED') return result(409, { success: false, error: 'Candidate could not be finalized' });
    }
    return result(created ? 201 : 200, {
        success: true,
        outcome: 'APPROVED',
        candidateId: candidate.id,
        subscription: {
            _id: subscription.id ?? subscription._id,
            name: subscription.name,
            amount: subscription.amount,
            currency: subscription.currency,
            billingCycle: subscription.billingCycle,
            category: subscription.category,
            renewalDate: subscription.renewalDate,
            status: subscription.status,
            source: subscription.source,
        },
    });
}

export { CANDIDATE_FIELDS, OVERRIDE_FIELDS, isCandidateId };
