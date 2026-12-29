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

// Amount extraction patterns paired with exact currency (supports comma thousands and decimals)
const AMOUNT_PATTERNS = [
    { regex: /\$\s*(\d{1,3}(?:,\d{3})+|\d+(?:[.,]\d{1,2})?)/, currency: 'USD' },                  // $9.99, $1,299.00
    { regex: /\bUSD\s*(\d{1,3}(?:,\d{3})+|\d+(?:[.,]\d{1,2})?)/i, currency: 'USD' },               // USD 9.99
    { regex: /(\d{1,3}(?:,\d{3})+|\d+(?:[.,]\d{1,2})?)\s*(?:USD|dollars?)\b/i, currency: 'USD' },  // 9.99 USD
    { regex: /₹\s*(\d{1,3}(?:,\d{3})+|\d+(?:[.,]\d{1,2})?)/, currency: 'INR' },                    // ₹199, ₹1,499
    { regex: /\b(?:INR|Rs\.?)\s*(\d{1,3}(?:,\d{3})+|\d+(?:[.,]\d{1,2})?)/i, currency: 'INR' },     // INR 199, Rs. 199
    { regex: /(\d{1,3}(?:,\d{3})+|\d+(?:[.,]\d{1,2})?)\s*(?:INR|rupees?)\b/i, currency: 'INR' },   // 199 INR
    { regex: /€\s*(\d{1,3}(?:,\d{3})+|\d+(?:[.,]\d{1,2})?)/, currency: 'EUR' },                    // €9.99
    { regex: /\bEUR\s*(\d{1,3}(?:,\d{3})+|\d+(?:[.,]\d{1,2})?)/i, currency: 'EUR' },               // EUR 9.99
    { regex: /(\d{1,3}(?:,\d{3})+|\d+(?:[.,]\d{1,2})?)\s*(?:EUR|euros?)\b/i, currency: 'EUR' },    // 9.99 EUR
    { regex: /£\s*(\d{1,3}(?:,\d{3})+|\d+(?:[.,]\d{1,2})?)/, currency: 'GBP' },                    // £9.99
    { regex: /\bGBP\s*(\d{1,3}(?:,\d{3})+|\d+(?:[.,]\d{1,2})?)/i, currency: 'GBP' },               // GBP 9.99
    { regex: /(\d{1,3}(?:,\d{3})+|\d+(?:[.,]\d{1,2})?)\s*(?:GBP|pounds?)\b/i, currency: 'GBP' },   // 9.99 GBP
];

const toSafeString = (value) => (typeof value === 'string' ? value : '');

const parseAmountNumber = (raw) => {
    if (typeof raw !== 'string' || !raw) return NaN;
    let normalized = raw;
    if (raw.includes(',') && raw.includes('.')) {
        // Choose decimal separator by whichever comes last (1,299.00 vs 1.299,00)
        if (raw.lastIndexOf('.') > raw.lastIndexOf(',')) {
            normalized = raw.replace(/,/g, '');
        } else {
            normalized = raw.replace(/\./g, '').replace(',', '.');
        }
    } else if (raw.includes(',')) {
        normalized = /^\d{1,3}(?:,\d{3})+$/.test(raw)
            ? raw.replace(/,/g, '')
            : raw.replace(',', '.');
    }
    return parseFloat(normalized);
};

const parseValidDate = (value) => {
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

/**
 * Detect billing cycle from email content
 */
const detectBillingCycle = (text = '') => {
    if (typeof text !== 'string' || !text.trim()) return null;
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
    if (typeof text !== 'string' || !text.trim()) return ['unknown'];
    const types = [];
    for (const [type, pattern] of Object.entries(TRANSACTION_PATTERNS)) {
        if (pattern.test(text)) {
            types.push(type);
        }
    }
    return types.length > 0 ? types : ['unknown'];
};

/**
 * Extract amount from email content
 */
const extractAmount = (text = '') => {
    if (typeof text !== 'string' || !text.trim()) return null;
    for (const { regex, currency } of AMOUNT_PATTERNS) {
        const match = text.match(regex);
        if (match) {
            const amount = parseAmountNumber(match[1]);

            if (Number.isFinite(amount) && amount > 0 && amount < 10000) {
                return { amount, currency };
            }
        }
    }
    return null;
};

/**
 * Parse a single email for subscription data
 * @param {Object} email - Email object with subject, sender, snippet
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
        const messageId =
            typeof email.messageId === 'string' || Number.isFinite(email.messageId)
                ? email.messageId
                : undefined;
        const subject = toSafeString(email.subject);
        const sender = toSafeString(email.sender);
        const snippet = toSafeString(email.snippet) || toSafeString(email.body);
        const timestamp = email.timestamp;
        const parsedDate = parseValidDate(timestamp);

        // Combine all text for analysis
        const combinedText = `${subject} ${snippet}`.trim();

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
                renewalDate: parsedDate || new Date(),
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
    if (!Array.isArray(emails)) return {};
    const parsed = parseEmails(emails);
    const grouped = {};

    for (const email of parsed) {
        if (!email || !email.parsed || !email.vendorName || email.confidenceScore < 30) continue;

        const key = email.vendorName;
        if (!Object.prototype.hasOwnProperty.call(grouped, key)) {
            grouped[key] = [];
        }
        grouped[key].push(email);
    }

    return grouped;
};

export { BILLING_PATTERNS, TRANSACTION_PATTERNS };

