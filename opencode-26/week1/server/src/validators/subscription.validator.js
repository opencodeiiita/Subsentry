import {
  BILLING_CYCLES,
  DEFAULT_CURRENCY,
  SUBSCRIPTION_CATEGORIES,
  SUBSCRIPTION_SOURCES,
  SUBSCRIPTION_STATUS,
} from '../constants/subscription.constants.js';

/** Currencies the client offers (AddSubscriptionForm, CURRENCY_OPTIONS). */
export const SUPPORTED_CURRENCIES = Object.freeze(['USD', 'EUR', 'GBP', 'INR']);

export const NAME_MAX_LENGTH = 100;
export const AMOUNT_MAX = 1_000_000;

const ISO_DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

const isBlank = (value) =>
  value === undefined || value === null || (typeof value === 'string' && value.trim() === '');

const oneOf = (values) => `one of: ${values.join(', ')}`;

/** Accepts numbers and numeric strings ("9.99"); rejects NaN, Infinity and things like "12abc". */
const toAmount = (value) => {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(value)) return Number(value);
  return NaN;
};

/** Accepts Date objects, ISO strings and timestamps; rejects impossible dates like 2026-02-30. */
const toDate = (value) => {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === 'number') return Number.isFinite(value) ? new Date(value) : null;
  if (typeof value !== 'string') return null;

  const text = value.trim();
  const dateOnly = ISO_DATE_ONLY.exec(text);
  if (dateOnly) {
    const [, y, m, d] = dateOnly.map(Number);
    const date = new Date(Date.UTC(y, m - 1, d));
    // Date.UTC rolls 2026-02-30 over to March; reject it instead.
    return date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? date : null;
  }
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
};

const toBoolean = (value) => {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
};

/** Lower-cases an optional enum value; falls back to `fallback` when it is missing. */
const normalizeEnum = (input, field, allowed, fallback, errors) => {
  if (isBlank(input)) return fallback;
  const value = typeof input === 'string' ? input.trim().toLowerCase() : input;
  if (!allowed.includes(value)) {
    errors.push({ field, message: `${field} must be ${oneOf(allowed)}` });
    return undefined;
  }
  return value;
};

/**
 * Validates and normalises a subscription payload before it reaches Mongoose.
 *
 * Returns `{ value, errors }`. `errors` is a list of `{ field, message }`; when it is
 * empty, `value` holds only known fields, trimmed and normalised, with defaults filled in.
 */
export const validateSubscriptionPayload = (data) => {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return { value: null, errors: [{ field: 'body', message: 'Request body must be a JSON object' }] };
  }

  const errors = [];
  const value = {};

  // name
  if (isBlank(data.name)) {
    errors.push({ field: 'name', message: 'name is required' });
  } else if (typeof data.name !== 'string') {
    errors.push({ field: 'name', message: 'name must be text' });
  } else {
    value.name = data.name.trim().replace(/\s+/g, ' ');
    if (value.name.length > NAME_MAX_LENGTH) {
      errors.push({ field: 'name', message: `name must be at most ${NAME_MAX_LENGTH} characters` });
    }
  }

  // amount
  if (isBlank(data.amount)) {
    errors.push({ field: 'amount', message: 'amount is required' });
  } else {
    const amount = toAmount(data.amount);
    if (!Number.isFinite(amount)) {
      errors.push({ field: 'amount', message: 'amount must be a number' });
    } else if (amount < 0) {
      errors.push({ field: 'amount', message: 'amount cannot be negative' });
    } else if (amount > AMOUNT_MAX) {
      errors.push({ field: 'amount', message: `amount cannot be more than ${AMOUNT_MAX}` });
    } else {
      value.amount = Math.round(amount * 100) / 100;
    }
  }

  // currency (optional, defaults to USD)
  if (isBlank(data.currency)) {
    value.currency = DEFAULT_CURRENCY;
  } else if (typeof data.currency !== 'string') {
    errors.push({ field: 'currency', message: 'currency must be a 3-letter code' });
  } else {
    const currency = data.currency.trim().toUpperCase();
    if (!SUPPORTED_CURRENCIES.includes(currency)) {
      errors.push({ field: 'currency', message: `currency must be ${oneOf(SUPPORTED_CURRENCIES)}` });
    } else {
      value.currency = currency;
    }
  }

  // billingCycle (required)
  if (isBlank(data.billingCycle)) {
    errors.push({ field: 'billingCycle', message: 'billingCycle is required' });
  } else {
    value.billingCycle = normalizeEnum(data.billingCycle, 'billingCycle', Object.values(BILLING_CYCLES), undefined, errors);
  }

  // renewalDate (required)
  if (isBlank(data.renewalDate)) {
    errors.push({ field: 'renewalDate', message: 'renewalDate is required' });
  } else {
    value.renewalDate = toDate(data.renewalDate);
    if (!value.renewalDate) {
      errors.push({ field: 'renewalDate', message: 'renewalDate must be a valid date' });
    }
  }

  // isTrial + trialEndsAt
  const isTrial = isBlank(data.isTrial) ? false : toBoolean(data.isTrial);
  if (isTrial === undefined) {
    errors.push({ field: 'isTrial', message: 'isTrial must be true or false' });
  } else {
    value.isTrial = isTrial;
  }

  if (isTrial) {
    if (isBlank(data.trialEndsAt)) {
      errors.push({ field: 'trialEndsAt', message: 'trialEndsAt is required when isTrial is true' });
    } else {
      value.trialEndsAt = toDate(data.trialEndsAt);
      if (!value.trialEndsAt) {
        errors.push({ field: 'trialEndsAt', message: 'trialEndsAt must be a valid date' });
      } else if (value.renewalDate && value.trialEndsAt > value.renewalDate) {
        errors.push({ field: 'trialEndsAt', message: 'trialEndsAt cannot be after renewalDate' });
      }
    }
  }
  // A trial end date without a trial is dropped rather than stored.

  // Optional enums with model defaults.
  value.category = normalizeEnum(data.category, 'category', Object.values(SUBSCRIPTION_CATEGORIES), SUBSCRIPTION_CATEGORIES.OTHER, errors);
  value.source = normalizeEnum(data.source, 'source', Object.values(SUBSCRIPTION_SOURCES), SUBSCRIPTION_SOURCES.MANUAL, errors);
  value.status = normalizeEnum(data.status, 'status', Object.values(SUBSCRIPTION_STATUS), SUBSCRIPTION_STATUS.ACTIVE, errors);

  return errors.length > 0 ? { value: null, errors } : { value, errors };
};

/** Backwards-compatible check: the first error message, or null when the payload is valid. */
export const validateCreateSubscription = (data) => {
  const { errors } = validateSubscriptionPayload(data);
  return errors.length > 0 ? errors[0].message : null;
};
