/**
 * Service to calculate confidence scores for extracted subscription data
 */

import { BILLING_CYCLES } from '../constants/subscription.constants.js';

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

const VALID_BILLING_CYCLES = new Set(Object.values(BILLING_CYCLES));
const STRONG_TRANSACTION_KEYWORDS = new Set(['subscription', 'renewal', 'invoice', 'receipt']);
const NEGATIVE_SUBJECT_PATTERNS = [/verify/i, /code/i, /login/i, /alert/i, /digest/i, /newsletter/i];

const isValidDate = (value) => {
    if (value instanceof Date) {
        return !Number.isNaN(value.getTime());
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        return Boolean(trimmed) && !Number.isNaN(new Date(trimmed).getTime());
    }
    return false;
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
        originalSubject
    } = extractionResult;

    // 1. Vendor Confidence
    const vendorName =
        vendorMatch && typeof vendorMatch === 'object' && !Array.isArray(vendorMatch) && typeof vendorMatch.name === 'string'
            ? vendorMatch.name.trim()
            : '';

    if (vendorName) {
        if (vendorMatch.method === 'REGEX_MATCH') {
            score += 40;
            signals.push(`Exact vendor match: ${vendorName}`);
        } else if (vendorMatch.method === 'FUZZY_MATCH') {
            const similarity = Number.isFinite(vendorMatch.confidence) ? clamp(vendorMatch.confidence, 0, 1) : 0;
            score += 20 + (similarity * 20); // 20-40 points based on similarity
            signals.push(`Fuzzy vendor match: ${vendorName} (${Math.round(similarity * 100)}%)`);
        } else {
            score += 10;
            signals.push(`Extracted potential vendor: ${vendorName}`);
        }
    }

    // 2. Financial Data
    if (typeof amount === 'number' && Number.isFinite(amount) && amount > 0) {
        score += 25;
        signals.push('Found transaction amount');
    }

    // 3. Subscription Metadata
    const normalizedBillingCycle =
        typeof billingCycle === 'string' ? billingCycle.trim().toLowerCase() : '';
    if (VALID_BILLING_CYCLES.has(normalizedBillingCycle)) {
        score += 15;
        signals.push(`Detected billing cycle: ${normalizedBillingCycle}`);
    }

    if (isValidDate(renewalDate)) {
        score += 10;
        signals.push('Found date');
    }

    // 4. Transaction Context
    if (Array.isArray(transactionTypes)) {
        const cleanedTypes = transactionTypes
            .filter((t) => typeof t === 'string')
            .map((t) => t.trim().toLowerCase())
            .filter(Boolean);
        const hasStrongKeyword = cleanedTypes.some((t) => STRONG_TRANSACTION_KEYWORDS.has(t));

        if (hasStrongKeyword) {
            score += 10;
            signals.push(`Found transaction keywords: ${cleanedTypes.join(', ')}`);
        }
    }

    // 5. Negative Signals
    if (typeof originalSubject === 'string' && originalSubject.trim()) {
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
        signals
    };
};
