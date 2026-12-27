import { BILLING_CYCLES } from '../constants/subscription.constants.js';

/**
 * Service to calculate confidence scores for extracted subscription data
 */

const KNOWN_BILLING_CYCLES = Object.values(BILLING_CYCLES);
const STRONG_TRANSACTION_KEYWORDS = ['subscription', 'renewal', 'invoice', 'receipt'];
const NEGATIVE_SUBJECT_PATTERNS = [/verify/i, /\b(?:code|passcode|otp)\b/i, /login/i, /alert/i, /digest/i, /newsletter/i];

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;

const isValidDate = (value) => {
    if (!(value instanceof Date || typeof value === 'string' || typeof value === 'number')) {
        return false;
    }
    if (typeof value === 'string' && !value.trim()) {
        return false;
    }
    if (typeof value === 'number' && (!Number.isFinite(value) || value <= 0)) {
        return false;
    }
    return Number.isFinite(new Date(value).getTime());
};

export const calculateConfidence = (extractionResult) => {
    if (!extractionResult || typeof extractionResult !== 'object' || Array.isArray(extractionResult)) {
        return { score: 0, signals: [] };
    }

    let score = 0;
    const signals = [];

    const {
        vendorMatch, // { name, method, confidence }
        amount,
        billingCycle,
        transactionTypes,
        renewalDate,
        originalSubject,
    } = extractionResult;

    // 1. Vendor Confidence
    if (isNonEmptyString(vendorMatch?.name)) {
        const vendorName = vendorMatch.name.trim();
        if (vendorMatch.method === 'REGEX_MATCH') {
            score += 40;
            signals.push(`Exact vendor match: ${vendorName}`);
        } else if (vendorMatch.method === 'FUZZY_MATCH') {
            const similarity = Number.isFinite(vendorMatch.confidence)
                ? clamp(vendorMatch.confidence, 0, 1)
                : 0;
            score += 20 + similarity * 20; // 20-40 points based on similarity
            signals.push(`Fuzzy vendor match: ${vendorName} (${Math.round(similarity * 100)}%)`);
        } else {
            score += 10;
            signals.push(`Extracted potential vendor: ${vendorName}`);
        }
    }

    // 2. Financial Data
    if (Number.isFinite(amount) && amount > 0) {
        score += 25;
        signals.push('Found transaction amount');
    }

    // 3. Subscription Metadata
    if (KNOWN_BILLING_CYCLES.includes(billingCycle)) {
        score += 15;
        signals.push(`Detected billing cycle: ${billingCycle}`);
    }

    if (isValidDate(renewalDate)) {
        score += 10;
        signals.push('Found date');
    }

    // 4. Transaction Context
    if (Array.isArray(transactionTypes)) {
        const cleanedTypes = transactionTypes
            .filter(isNonEmptyString)
            .map((type) => type.trim());

        const hasStrongKeyword = cleanedTypes.some((type) =>
            STRONG_TRANSACTION_KEYWORDS.includes(type.toLowerCase())
        );

        if (hasStrongKeyword) {
            score += 10;
            signals.push(`Found transaction keywords: ${cleanedTypes.join(', ')}`);
        }
    }

    // 5. Negative Signals
    if (typeof originalSubject === 'string') {
        for (const pattern of NEGATIVE_SUBJECT_PATTERNS) {
            if (pattern.test(originalSubject)) {
                score -= 20;
                signals.push('Subject contains non-subscription keywords');
                break;
            }
        }
    }

    // Clamp score 0-100
    return {
        score: clamp(Math.round(score), 0, 100),
        signals,
    };
};
