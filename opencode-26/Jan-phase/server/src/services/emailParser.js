import { resolveVendor } from './vendorResolver.js';
import { calculateConfidence } from './confidenceScorer.js';

/**
 * Email Parser Service
 * Extracts subscription data from email metadata using rule-based parsing
 */

const MAX_PARSED_AMOUNT = 1_000_000;

const BILLING_PATTERNS = {
    monthly: /\bmonthly\b|per\s*month|\/\s*(?:month|mo)\b|each\s*month|every\s*month/i,
    yearly: /\byearly\b|\bannual(?:ly)?\b|per\s*year|\/\s*(?:year|yr)\b|each\s*year|every\s*year/i,
    weekly: /\bweekly\b|per\s*week|\/\s*(?:week|wk)\b|each\s*week|every\s*week/i,
};

const TRANSACTION_PATTERNS = {
    renewal: /\brenewal\b|\brenewed\b|\brenewing\b|auto.?renew/i,
    payment: /\bpayment\b|\bpaid\b|\bcharged\b|\bcharge\b|\btransaction\b/i,
    invoice: /\binvoice\b|\bbill\b|\bbilling\b|\breceipt\b/i,
    subscription: /\bsubscription\b|\bsubscribed\b|\bsubscribe\b/i,
    trial: /\btrial\b|free\s*trial/i,
    cancelled: /\bcancel\b|\bcancelled\b|\bcanceled\b/i,
};

// Order matters: the grouped formats must be tried before the plain number.
// Reject partial prices while allowing sentence punctuation after the amount.
const NUM_PATTERN = '(' + [
    '\\d{1,2}(?:,\\d{2})+,\\d{3}(?:\\.\\d{1,2})?', // Indian: 1,49,900.00
    '\\d{1,3}(?:\\.\\d{3})+,\\d{1,2}', // European: 1.299,00
    '\\d{1,3}(?:,\\d{3})+(?:\\.\\d{1,2})?', // US: 1,299.99
    '\\d+(?:[.,]\\d{1,2})?',
].join('|') + ')(?!\\d|[.,]+\\d)';

// Words that mark an amount as a saving rather than a charge, or as the real charge.
const DISCOUNT_BEFORE = /\b(?:save[ds]?|discount(?: of)?|cashback(?: of)?)\b[^.!?\d]{0,12}$/i;
const DISCOUNT_AFTER = /^\s*(?:off\b|discount\b|cashback\b|saved\b)/i;
const CHARGE_BEFORE = /\b(?:total|charged|then|renews? at|amount due)\b[^.!?\d]{0,20}$/i;

const AMOUNT_RULES = [
    { currency: 'USD', pattern: new RegExp(`(?<!-)(?:US\\s*)?\\$\\s*(?<![\\d-])${NUM_PATTERN}`, 'i') },
    { currency: 'USD', pattern: new RegExp(`(?<![\\d.,-])${NUM_PATTERN}\\s*(?:USD|dollars?)\\b`, 'i') },
    { currency: 'USD', pattern: new RegExp(`\\bUSD\\s*(?<![\\d.,-])${NUM_PATTERN}`, 'i') },
    { currency: 'INR', pattern: new RegExp(`(?<!-)(?:₹|\\bRs\\.?)\\s*(?<![\\d-])${NUM_PATTERN}`, 'i') },
    { currency: 'INR', pattern: new RegExp(`(?<![\\d.,-])${NUM_PATTERN}\\s*(?:INR|rupees?)\\b`, 'i') },
    { currency: 'INR', pattern: new RegExp(`\\bINR\\s*(?<![\\d.,-])${NUM_PATTERN}`, 'i') },
    { currency: 'EUR', pattern: new RegExp(`(?<!-)€\\s*(?<![\\d-])${NUM_PATTERN}`) },
    { currency: 'EUR', pattern: new RegExp(`(?<![\\d.,-])${NUM_PATTERN}\\s*(?:EUR|euros?)\\b`, 'i') },
    { currency: 'EUR', pattern: new RegExp(`\\bEUR\\s*(?<![\\d.,-])${NUM_PATTERN}`, 'i') },
    { currency: 'GBP', pattern: new RegExp(`(?<!-)£\\s*(?<![\\d-])${NUM_PATTERN}`) },
    { currency: 'GBP', pattern: new RegExp(`(?<![\\d.,-])${NUM_PATTERN}\\s*(?:GBP|pounds?)\\b`, 'i') },
    { currency: 'GBP', pattern: new RegExp(`\\bGBP\\s*(?<![\\d.,-])${NUM_PATTERN}`, 'i') },
];

const toCleanText = (value) => {
    if (typeof value !== 'string') return '';
    return value
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
};

const toValidDate = (value) => {
    if (!(value instanceof Date || typeof value === 'string' || typeof value === 'number')) {
        return null;
    }
    if (typeof value === 'string' && !value.trim()) {
        return null;
    }
    if (typeof value === 'number' && (!Number.isFinite(value) || value <= 0)) {
        return null;
    }
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? parsed : null;
};

const parseNumericAmount = (raw) => {
    if (typeof raw !== 'string') return null;

    let normalized = raw;
    if (normalized.includes(',') && normalized.includes('.')) {
        // Whichever separator comes last is the decimal point.
        normalized = normalized.lastIndexOf(',') > normalized.lastIndexOf('.')
            ? normalized.replace(/\./g, '').replace(',', '.')
            : normalized.replace(/,/g, '');
    } else if (/^\d{1,3}(?:,\d{2,3})*,\d{3}$/.test(normalized)) {
        normalized = normalized.replace(/,/g, '');
    } else if (normalized.includes(',')) {
        normalized = normalized.replace(',', '.');
    }

    const amount = Number.parseFloat(normalized);
    if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_PARSED_AMOUNT) {
        return null;
    }
    return amount;
};

/**
 * Detect billing cycle from email content
 */
const detectBillingCycle = (text = '') => {
    const cleanText = toCleanText(text);
    if (!cleanText) return null;

    for (const [cycle, pattern] of Object.entries(BILLING_PATTERNS)) {
        if (pattern.test(cleanText)) {
            return cycle;
        }
    }
    return null;
};

/**
 * Detect transaction type from email content
 */
const detectTransactionType = (text = '') => {
    const cleanText = toCleanText(text);
    if (!cleanText) return ['unknown'];

    const types = [];
    for (const [type, pattern] of Object.entries(TRANSACTION_PATTERNS)) {
        if (pattern.test(cleanText)) {
            types.push(type);
        }
    }
    return types.length > 0 ? types : ['unknown'];
};

/**
 * Extract amount from email content
 */
const extractAmount = (text = '') => {
    const cleanText = toCleanText(text);
    if (!cleanText) return null;

    const candidates = [];
    for (const { currency, pattern } of AMOUNT_RULES) {
        const globalPattern = new RegExp(pattern.source, `${pattern.flags}g`);
        for (const match of cleanText.matchAll(globalPattern)) {
            const amount = parseNumericAmount(match[1]);
            if (amount === null) continue; // also drops $0.00 trial lines

            const before = cleanText.slice(0, match.index);
            const after = cleanText.slice(match.index + match[0].length);
            if (DISCOUNT_BEFORE.test(before) || DISCOUNT_AFTER.test(after)) continue;

            candidates.push({ amount, currency, isCharge: CHARGE_BEFORE.test(before) });
        }
    }

    const best = candidates.find((c) => c.isCharge) || candidates[0];
    return best ? { amount: best.amount, currency: best.currency } : null;
};

/**
 * Parse a single email for subscription data
 * @param {Object} email - Email object with subject, sender, snippet/body
 */
export const parseEmail = (email) => {
    if (!email || typeof email !== 'object' || Array.isArray(email)) {
        return {
            messageId: undefined,
            parsed: false,
            error: 'Failed to parse email',
        };
    }

    try {
        const messageId =
            typeof email.messageId === 'string' && email.messageId.trim()
                ? email.messageId.trim()
                : typeof email.messageId === 'number' && Number.isFinite(email.messageId)
                  ? String(email.messageId)
                  : undefined;

        const subject = toCleanText(email.subject);
        const sender = toCleanText(email.sender);
        const snippet = toCleanText(email.snippet);
        const body = toCleanText(email.body);
        const parsedDate = toValidDate(email.timestamp);

        const combinedText = [subject, snippet, body].filter(Boolean).join(' ');

        // 1. Resolve Vendor
        const vendorResolveResult = resolveVendor(sender, sender, subject);
        const serviceName = vendorResolveResult ? vendorResolveResult.name : null;

        // 2. Extract Data
        const billingCycle = detectBillingCycle(combinedText);
        const transactionTypes = detectTransactionType(combinedText);
        const amountData = extractAmount(combinedText);

        // 3. Calculate Confidence
        const confidenceResult = calculateConfidence({
            vendorMatch: vendorResolveResult,
            amount: amountData?.amount,
            billingCycle,
            transactionTypes,
            renewalDate: parsedDate,
            originalSubject: subject,
        });

        return {
            messageId,
            parsed: true,

            // Core Identity
            vendorName: serviceName,
            rawVendor: sender,
            vendorIcon: vendorResolveResult?.icon || 'default',

            // Confidence
            confidenceScore: confidenceResult.score,
            signals: confidenceResult.signals,

            // Extracted Info
            extractedData: {
                billingCycle: billingCycle || 'monthly',
                amount: amountData?.amount || null,
                currency: amountData?.currency || null,
                transactionTypes,
                renewalDate: parsedDate || new Date(),
            },

            // Metadata
            originalSubject: subject,
            originalSender: sender,
            emailTimestamp: email.timestamp,
        };
    } catch (error) {
        console.error('Error parsing email:', error);
        return {
            messageId: typeof email.messageId === 'string' ? email.messageId : undefined,
            parsed: false,
            error: 'Failed to parse email',
        };
    }
};

/**
 * Parse multiple emails
 * @param {Array} emails - Array of email objects
 */
export const parseEmails = (emails = []) => {
    if (!Array.isArray(emails)) return [];
    return emails.map(email => parseEmail(email));
};

/**
 * Parse and group by service (Legacy support / for direct view)
 */
export const parseAndGroupByService = (emails = []) => {
    const parsed = parseEmails(emails);
    const grouped = {};

    for (const email of parsed) {
        if (!email || !email.parsed || !email.vendorName || email.confidenceScore < 30) continue;

        const key = email.vendorName;
        if (key === '__proto__' || key === 'constructor' || key === 'toString') continue;

        if (!Object.prototype.hasOwnProperty.call(grouped, key)) {
            grouped[key] = [];
        }
        grouped[key].push(email);
    }

    return grouped;
};

export { BILLING_PATTERNS, TRANSACTION_PATTERNS };
