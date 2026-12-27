/**
 * Service to calculate confidence scores for extracted subscription data
 */

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

const isValidDate = (value) => {
    if (value instanceof Date) {
        return Number.isFinite(value.getTime());
    }
    if (typeof value === 'string' && value.trim().length > 0) {
        return Number.isFinite(new Date(value).getTime());
    }
    return false;
};

const NEGATIVE_SUBJECT_PATTERNS = [
    /\bverify\b/i,
    /\bcode\b/i,
    /\blogin\b/i,
    /\balert\b/i,
    /\bdigest\b/i,
    /\bnewsletter\b/i
];

export const calculateConfidence = (extractionResult) => {
    let score = 0;
    const signals = [];

    const payload = extractionResult && typeof extractionResult === 'object' ? extractionResult : {};
    const {
        vendorMatch, // { name, method, confidence }
        amount,
        billingCycle,
        transactionTypes,
        renewalDate,
        originalSubject
    } = payload;

    // 1. Vendor Confidence
    const vendorName = typeof vendorMatch?.name === 'string' ? vendorMatch.name.trim() : '';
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
    if (Number.isFinite(amount) && amount > 0) {
        score += 25;
        signals.push('Found transaction amount');
    }

    // 3. Subscription Metadata
    const cycle = typeof billingCycle === 'string' ? billingCycle.trim() : '';
    if (cycle) {
        score += 15;
        signals.push(`Detected billing cycle: ${cycle}`);
    }

    if (isValidDate(renewalDate)) {
        score += 10;
        signals.push('Found date');
    }

    // 4. Transaction Context
    if (Array.isArray(transactionTypes)) {
        const strongKeywords = ['subscription', 'renewal', 'invoice', 'receipt'];
        const validTypes = transactionTypes
            .filter(t => typeof t === 'string' && t.trim().length > 0)
            .map(t => t.trim());
        const hasStrongKeyword = validTypes.some(t => strongKeywords.includes(t.toLowerCase()));

        if (hasStrongKeyword) {
            score += 10;
            signals.push(`Found transaction keywords: ${validTypes.join(', ')}`);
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
