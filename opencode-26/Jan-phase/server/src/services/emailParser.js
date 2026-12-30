import { resolveVendor } from './vendorResolver.js';
import { calculateConfidence } from './confidenceScorer.js';

/**
 * Email Parser Service
 * Extracts subscription data from email metadata using rule-based parsing
 */

const MAX_PARSED_AMOUNT = 1_000_000;

const BILLING_PATTERNS = {
    monthly: /\bmonthly\b|\bper\s*month\b|\/\s*(?:month|mo)\b|\beach\s*month\b|\bevery\s*month\b/i,
    yearly: /\byearly\b|\bannual(?:ly)?\b|\bper\s*year\b|\/\s*(?:year|yr)\b|\beach\s*year\b|\bevery\s*year\b/i,
    weekly: /\bweekly\b|\bper\s*week\b|\/\s*(?:week|wk)\b|\beach\s*week\b|\bevery\s*week\b/i,
};

const TRANSACTION_PATTERNS = {
    renewal: /\brenewal\b|\brenewed\b|\brenewing\b|auto.?renew/i,
    payment: /\bpayment\b|\bpaid\b|\bcharged\b|\bcharge\b|\btransaction\b/i,
    invoice: /\binvoice\b|\bbill\b|\bbilling\b|\breceipt\b/i,
    subscription: /\bsubscription\b|\bsubscribed\b|\bsubscribe\b/i,
    trial: /\btrial\b|free\s*trial/i,
    cancelled: /\bcancel\b|\bcancelled\b|\bcanceled\b/i,
};

// Reject partial prices while allowing sentence punctuation after the amount.
const NUM_PATTERN = '(\\d{1,3}(?:,\\d{3})+(?:\\.\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?)(?!\\d|[.,]+\\d)';

const AMOUNT_RULES = [
    { currency: 'USD', pattern: new RegExp(`(?<![A-Za-z-\\u2212])(?:US\\s*)?\\$\\s*(?<![\\d-\\u2212])${NUM_PATTERN}`, 'i') },
    { currency: 'USD', pattern: new RegExp(`(?<![\\d.,-\\u2212])${NUM_PATTERN}\\s*(?:USD|dollars?)\\b`, 'i') },
    { currency: 'USD', pattern: new RegExp(`\\bUSD\\s*(?<![\\d.,-\\u2212])${NUM_PATTERN}`, 'i') },
    { currency: 'INR', pattern: new RegExp(`(?<![-\\u2212])(?:₹|\\bRs\\.?)\\s*(?<![\\d-\\u2212])${NUM_PATTERN}`, 'i') },
    { currency: 'INR', pattern: new RegExp(`(?<![\\d.,-\\u2212])${NUM_PATTERN}\\s*(?:INR|rupees?)\\b`, 'i') },
    { currency: 'INR', pattern: new RegExp(`\\bINR\\s*(?<![\\d.,-\\u2212])${NUM_PATTERN}`, 'i') },
    { currency: 'EUR', pattern: new RegExp(`(?<![-\\u2212])€\\s*(?<![\\d-\\u2212])${NUM_PATTERN}`) },
    { currency: 'EUR', pattern: new RegExp(`(?<![\\d.,-\\u2212])${NUM_PATTERN}\\s*(?:EUR|euros?)\\b`, 'i') },
    { currency: 'EUR', pattern: new RegExp(`\\bEUR\\s*(?<![\\d.,-\\u2212])${NUM_PATTERN}`, 'i') },
    { currency: 'GBP', pattern: new RegExp(`(?<![-\\u2212])£\\s*(?<![\\d-\\u2212])${NUM_PATTERN}`) },
    { currency: 'GBP', pattern: new RegExp(`(?<![\\d.,-\\u2212])${NUM_PATTERN}\\s*(?:GBP|pounds?)\\b`, 'i') },
    { currency: 'GBP', pattern: new RegExp(`\\bGBP\\s*(?<![\\d.,-\\u2212])${NUM_PATTERN}`, 'i') },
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
        normalized = normalized.replace(/,/g, '');
    } else if (/^\d{1,3}(?:,\d{3})+$/.test(normalized)) {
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

    for (const { currency, pattern } of AMOUNT_RULES) {
        const globalPattern = new RegExp(
            pattern.source,
            pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`,
        );
        for (const match of cleanText.matchAll(globalPattern)) {
            const amount = parseNumericAmount(match[1]);
            if (amount !== null) {
                return { amount, currency };
            }
        }
    }
    return null;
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
        if (key === '__proto__' || Object.prototype.hasOwnProperty.call(Object.prototype, key)) continue;

        if (!Object.prototype.hasOwnProperty.call(grouped, key)) {
            grouped[key] = [];
        }
        grouped[key].push(email);
    }

    return grouped;
};

export { BILLING_PATTERNS, TRANSACTION_PATTERNS };
