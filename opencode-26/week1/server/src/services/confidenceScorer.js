/**
 * Service to calculate confidence scores for extracted subscription data
 */

const STRONG_TRANSACTION_KEYWORDS = new Set([
    'subscription',
    'renewal',
    'invoice',
    'receipt'
]);

const NEGATIVE_SUBJECT_PATTERNS = [
    /\bverify\b/i,
    /\b(?:code|passcode|otp)\b/i,
    /\blogin\b/i,
    /\balert\b/i,
    /\bdigest\b/i,
    /\bnewsletter\b/i
];

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

const isPlainObject = (value) =>
    Boolean(value && typeof value === 'object' && !Array.isArray(value));

const isValidDate = (value) => {
    if (value instanceof Date) {
        return !Number.isNaN(value.getTime());
    }
    if (typeof value === 'string') {
        return value.trim().length > 0 && !Number.isNaN(new Date(value).getTime());
    }
    return false;
};

export const calculateConfidence = (extractionResult) => {
    if (!isPlainObject(extractionResult)) {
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
    const vendorName = isPlainObject(vendorMatch) && typeof vendorMatch.name === 'string'
        ? vendorMatch.name.trim()
        : '';

    if (vendorName) {
        if (vendorMatch.method === 'REGEX_MATCH') {
            score += 40;
            signals.push(`Exact vendor match: ${vendorName}`);
        } else if (vendorMatch.method === 'FUZZY_MATCH') {
            const similarity = Number.isFinite(vendorMatch.confidence)
                ? clamp(vendorMatch.confidence, 0, 1)
                : 0;
            score += 20 + (similarity * 20); // 20-40 points based on similarity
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
    if (typeof billingCycle === 'string' && billingCycle.trim()) {
        score += 15;
        signals.push(`Detected billing cycle: ${billingCycle.trim()}`);
    }

    if (isValidDate(renewalDate)) {
        score += 10;
        signals.push('Found date');
    }

    // 4. Transaction Context
    if (Array.isArray(transactionTypes)) {
        const cleanedTypes = transactionTypes
            .filter((t) => typeof t === 'string' && t.trim().length > 0)
            .map((t) => t.trim());
        const hasStrongKeyword = cleanedTypes.some((t) =>
            STRONG_TRANSACTION_KEYWORDS.has(t.toLowerCase())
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
        signals
    };
};
