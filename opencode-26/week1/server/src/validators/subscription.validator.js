import {
  BILLING_CYCLES,
  DEFAULT_CURRENCY,
  SUBSCRIPTION_CATEGORIES,
  SUBSCRIPTION_SOURCES,
  SUBSCRIPTION_STATUS,
} from '../constants/subscription.constants.js';

const MAX_NAME_LENGTH = 200;

// ISO 4217 codes known to the runtime.
const CURRENCIES = new Set(Intl.supportedValuesOf('currency'));

const isMissing = (value) =>
  value === undefined || value === null || (typeof value === 'string' && value.trim() === '');

/**
 * Parse an ISO date (YYYY-MM-DD, with or without a time) or a Date.
 * new Date('2026-02-30') silently rolls over to 2 March, so the day is checked first.
 */
const parseDate = (value) => {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : new Date(value);
  if (typeof value !== 'string') return null;

  const match = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(value.trim());
  if (!match) return null;

  const [year, month, day] = match.slice(1).map(Number);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth) return null;

  const date = new Date(value.trim());
  return Number.isNaN(date.getTime()) ? null : date;
};

/**
 * Check and clean a create-subscription payload.
 * Only known fields are copied, so a client cannot set _id, userId or timestamps.
 * @param {unknown} data - Raw request body
 * @returns {{ value: object|null, errors: { field: string, message: string }[] }}
 *   value is null when there are errors
 */
export const normalizeSubscription = (data) => {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return { value: null, errors: [{ field: 'body', message: 'Request body must be an object' }] };
  }

  const errors = [];
  const value = {};
  const fail = (field, message) => errors.push({ field, message });
  const missing = (field) => fail(field, `Missing required field: ${field}`);

  if (isMissing(data.name)) missing('name');
  else if (typeof data.name !== 'string') fail('name', 'Name must be text');
  else if (data.name.trim().length > MAX_NAME_LENGTH) {
    fail('name', `Name must be at most ${MAX_NAME_LENGTH} characters`);
  } else value.name = data.name.trim();

  if (isMissing(data.amount)) missing('amount');
  else if (!Number.isFinite(data.amount) || data.amount < 0) {
    fail('amount', 'Amount must be a non-negative number');
  } else value.amount = data.amount;

  if (isMissing(data.currency)) value.currency = DEFAULT_CURRENCY;
  else {
    const currency = typeof data.currency === 'string' ? data.currency.trim().toUpperCase() : '';
    if (CURRENCIES.has(currency)) value.currency = currency;
    else fail('currency', 'Currency must be a valid 3-letter ISO 4217 code');
  }

  const readEnum = (field, options, message, fallback) => {
    if (isMissing(data[field])) {
      if (fallback === undefined) missing(field);
      else value[field] = fallback;
      return;
    }
    const option = typeof data[field] === 'string' ? data[field].trim().toLowerCase() : '';
    if (Object.values(options).includes(option)) value[field] = option;
    else fail(field, message);
  };

  readEnum('billingCycle', BILLING_CYCLES, 'Invalid billing cycle');
  readEnum('category', SUBSCRIPTION_CATEGORIES, 'Invalid category', SUBSCRIPTION_CATEGORIES.OTHER);
  readEnum('source', SUBSCRIPTION_SOURCES, 'Invalid source', SUBSCRIPTION_SOURCES.MANUAL);
  readEnum('status', SUBSCRIPTION_STATUS, 'Invalid status', SUBSCRIPTION_STATUS.ACTIVE);

  if (isMissing(data.renewalDate)) missing('renewalDate');
  else {
    const renewalDate = parseDate(data.renewalDate);
    if (renewalDate) value.renewalDate = renewalDate;
    else fail('renewalDate', 'renewalDate must be a valid ISO date');
  }

  if (isMissing(data.isTrial)) value.isTrial = false;
  else if (typeof data.isTrial !== 'boolean') fail('isTrial', 'isTrial must be true or false');
  else value.isTrial = data.isTrial;

  if (!isMissing(data.trialEndsAt)) {
    const trialEndsAt = parseDate(data.trialEndsAt);
    if (trialEndsAt) value.trialEndsAt = trialEndsAt;
    else fail('trialEndsAt', 'trialEndsAt must be a valid ISO date');
  } else if (data.isTrial === true) {
    fail('trialEndsAt', 'trialEndsAt is required when isTrial is true');
  }

  return errors.length > 0 ? { value: null, errors } : { value, errors };
};

/**
 * @param {unknown} data - Raw request body
 * @returns {string|null} the first error message, or null when the payload is valid
 */
export const validateCreateSubscription = (data) =>
  normalizeSubscription(data).errors[0]?.message ?? null;
