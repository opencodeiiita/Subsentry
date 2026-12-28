import { resolveVendor } from './vendorResolver.js';
import { calculateConfidence } from './confidenceScorer.js';

/**
 * Email Parser Service
 * Extracts subscription data from email metadata using rule-based parsing
 */

// Billing cycle patterns
const BILLING_PATTERNS = {
    monthly: /monthly|per\s*month|\/month|\/mo|each\s*month/i,
    yearly: /yearly|annual|per\s*year|\/year|\/yr|each\s*year/i,
    weekly: /weekly|per\s*week|\/week|each\s*week/i,
};

// Transaction type patterns
const TRANSACTION_PATTERNS = {
    renewal: /renewal|renewed|renewing|auto.?renew/i,
    payment: /payment|paid|charged|charge|transaction/i,
    invoice: /invoice|bill|billing|receipt/i,
    subscription: /subscription|subscribed|subscribe/i,
    trial: /trial|free\s*trial/i,
    cancelled: /cancel|cancelled|canceled/i,
};

// Include thousands groups without treating a fragment as a price.
const AMOUNT = /(?:\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:[.,]\d{1,2})?)/.source;
const amountAfter = (symbol) => new RegExp(symbol + '\\s*(' + AMOUNT + ')(?!\\d|[.,]\\d)');
const amountBefore = (unit) => new RegExp('(?<![\\d.,-])(' + AMOUNT + ')\\s*(?:' + unit + ')\\b', 'i');

const AMOUNT_PATTERNS = [
    ['USD', amountAfter('(?<!-)\\$')],
    ['USD', amountBefore('USD|dollars?')],
    ['INR', amountAfter('(?<!-)\u20b9')],
    ['INR', amountBefore('INR|rupees?')],
    ['EUR', amountAfter('(?<!-)\u20ac')],
    ['EUR', amountBefore('EUR|euros?')],
    ['GBP', amountAfter('(?<!-)\u00a3')],
    ['GBP', amountBefore('GBP|pounds?')],
];

const asString = (value) => (typeof value === 'string' ? value : '');

/**
 * Detect billing cycle from email content
 */
const detectBillingCycle = (text = '') => {
    for (const [cycle, pattern] of Object.entries(BILLING_PATTERNS)) {
        if (pattern.test(text)) {
            return cycle;
        }
    }
    return null;
};

/**
 * Detect transaction type from email content
 */
const detectTransactionType = (text = '') => {
    const types = [];
    for (const [type, pattern] of Object.entries(TRANSACTION_PATTERNS)) {
        if (pattern.test(text)) {
            types.push(type);
        }
    }
    return types.length > 0 ? types : ['unknown'];
};

// Keep the currency paired with the first valid amount in the message.
const extractAmount = (text) => {
    let earliest = Infinity;
    let price = null;

    for (const [currency, pattern] of AMOUNT_PATTERNS) {
        const match = text.match(pattern);
        if (!match || match.index >= earliest) continue;

        const raw = match[1];
        const normalized = /,\d{3}(?:[,.]|$)/.test(raw)
            ? raw.replace(/,/g, '')
            : raw.replace(',', '.');
        const amount = Number(normalized);

        if (Number.isFinite(amount) && amount > 0 && amount < 10000) {
            earliest = match.index;
            price = { amount, currency };
        }
    }

    return price;
};

/**
 * Parse a single email for subscription data
 * @param {Object} email - Email object with subject, sender, and snippet or body
 */
export const parseEmail = (email) => {
    if (!email || typeof email !== 'object' || Array.isArray(email)) {
        return {
            messageId: undefined,
            parsed: false,
            error: 'Failed to parse email'
        };
    }

    try {
        const { messageId, timestamp } = email;
        const subject = asString(email.subject);
        const sender = asString(email.sender);
        const snippet = asString(email.snippet);
        const content = snippet.trim() ? snippet : asString(email.body);

        // Combine all text for analysis
        const combinedText = `${subject} ${content}`;

        const vendorResolveResult = resolveVendor(sender, sender, subject);
        const serviceName = vendorResolveResult ? vendorResolveResult.name : null;

        // 2. Extract Data
        const billingCycle = detectBillingCycle(combinedText);
        const transactionTypes = detectTransactionType(combinedText);
        const amountData = extractAmount(combinedText);

        // A missing or invalid date shouldn't raise the confidence score.
        const timestampIsDateLike = typeof timestamp === 'string'
            || typeof timestamp === 'number'
            || timestamp instanceof Date;
        const parsedTimestamp = timestampIsDateLike ? new Date(timestamp) : null;
        const validTimestamp = parsedTimestamp && !Number.isNaN(parsedTimestamp.getTime())
            ? parsedTimestamp
            : null;

        // 3. Calculate Confidence
        const confidenceResult = calculateConfidence({
            vendorMatch: vendorResolveResult,
            amount: amountData?.amount,
            billingCycle,
            transactionTypes,
            renewalDate: validTimestamp,
            originalSubject: subject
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
                billingCycle: billingCycle || 'monthly', // Default to monthly if unknown but high confidence
                amount: amountData?.amount || null,
                currency: amountData?.currency || null,
                transactionTypes,
                renewalDate: validTimestamp || new Date(),
            },

            // Metadata
            originalSubject: subject,
            originalSender: sender,
            emailTimestamp: timestamp,
        };
    } catch (error) {
        console.error('Error parsing email:', error);
        return {
            messageId: email?.messageId,
            parsed: false,
            error: 'Failed to parse email'
        };
    }
};

/**
 * Parse a batch of emails in order. A non-array input returns an empty list.
 * @param {Array} emails - Array of email objects
 */
export const parseEmails = (emails) => {
    return Array.isArray(emails) ? emails.map(parseEmail) : [];
};

/**
 * Group parsed emails with enough evidence to identify a vendor.
 */
export const parseAndGroupByService = (emails) => {
    const grouped = new Map();

    for (const email of parseEmails(emails)) {
        if (!email?.vendorName || email.confidenceScore < 30) continue;

        const group = grouped.get(email.vendorName);
        if (group) {
            group.push(email);
        } else {
            grouped.set(email.vendorName, [email]);
        }
    }

    return Object.fromEntries(grouped);
};

export { BILLING_PATTERNS, TRANSACTION_PATTERNS };

