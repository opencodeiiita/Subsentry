import { BILLING_CYCLES } from '../constants/subscription.constants.js';

/**
 * Service to calculate confidence scores for extracted subscription data
 */

const KNOWN_BILLING_CYCLES = Object.values(BILLING_CYCLES);

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

const isText = (value) => typeof value === 'string' && value.trim() !== '';

// new Date() also accepts booleans and arrays, so check the type first
const isValidDate = (value) => {
    const isDateLike = value instanceof Date || isText(value) || (Number.isFinite(value) && value > 0);
    return isDateLike && !Number.isNaN(new Date(value).getTime());
};

export const calculateConfidence = (extractionResult) => {
    let score = 0;
    const signals = [];

    const {
        vendorMatch, // { name, method, confidence }
        amount,
        billingCycle,
        transactionTypes,
        renewalDate,
        originalSubject
    } = extractionResult ?? {};

    // 1. Vendor Confidence
    if (isText(vendorMatch?.name)) {
        if (vendorMatch.method === 'REGEX_MATCH') {
            score += 40;
            signals.push(`Exact vendor match: ${vendorMatch.name}`);
        } else if (vendorMatch.method === 'FUZZY_MATCH') {
            const similarity = Number.isFinite(vendorMatch.confidence) ? clamp(vendorMatch.confidence, 0, 1) : 0;
            score += 20 + (similarity * 20); // 20-40 points based on similarity
            signals.push(`Fuzzy vendor match: ${vendorMatch.name} (${Math.round(similarity * 100)}%)`);
        } else {
            score += 10;
            signals.push(`Extracted potential vendor: ${vendorMatch.name}`);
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
        const strongKeywords = ['subscription', 'renewal', 'invoice', 'receipt'];
        const keywords = transactionTypes.filter(isText);
        const hasStrongKeyword = keywords.some(t => strongKeywords.includes(t));

        if (hasStrongKeyword) {
            score += 10;
            signals.push(`Found transaction keywords: ${keywords.join(', ')}`);
        }
    }

    // 5. Negative Signals
    if (typeof originalSubject === 'string') {
        const negativePatterns = [/verify/i, /code/i, /login/i, /alert/i, /digest/i, /newsletter/i];
        for (const pattern of negativePatterns) {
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
        signals
    };
};
