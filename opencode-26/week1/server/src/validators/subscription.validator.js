import {
  BILLING_CYCLES,
  SUBSCRIPTION_CATEGORIES,
  SUBSCRIPTION_SOURCES,
  SUBSCRIPTION_STATUS,
  DEFAULT_CURRENCY,
} from '../constants/subscription.constants.js';

const NAME_MAX_LENGTH = 100;
const MAX_AMOUNT = 1_000_000;

const SUPPORTED_CURRENCIES = new Set(
  typeof Intl.supportedValuesOf === 'function'
    ? Intl.supportedValuesOf('currency')
    : ['USD', 'EUR', 'GBP', 'INR', 'JPY', 'CAD', 'AUD']
);

const isBlank = (value) =>
  value === undefined || value === null || (typeof value === 'string' && value.trim() === '');

const toDate = (value) => {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value !== 'string' && typeof value !== 'number') {
    return null;
  }
  if (typeof value === 'string' && value.trim() === '') {
    return null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const toBoolean = (value) => {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
};

const normalizeEnum = (value, allowed) => {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return Object.values(allowed).includes(normalized) ? normalized : null;
};

/**
 * Validates and normalizes a create-subscription payload.
 * Returns { valid, errors, value } where errors is a list of
 * { field, message } objects and value is the normalized payload.
 */
export const validateSubscriptionPayload = (data) => {
  const errors = [];
  const addError = (field, message) => errors.push({ field, message });

  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    addError('body', 'Request body must be a JSON object');
    return { valid: false, errors, value: null };
  }

  const value = { ...data };

  // name (vendor / service name)
  if (isBlank(data.name)) {
    addError('name', 'Missing required field: name');
  } else if (typeof data.name !== 'string') {
    addError('name', 'Name must be a string');
  } else {
    value.name = data.name.trim().replace(/\s+/g, ' ');
    if (value.name.length > NAME_MAX_LENGTH) {
      addError('name', `Name must be at most ${NAME_MAX_LENGTH} characters`);
    }
  }

  // amount
  if (isBlank(data.amount)) {
    addError('amount', 'Missing required field: amount');
  } else {
    const amount =
      typeof data.amount === 'string' && data.amount.trim() !== ''
        ? Number(data.amount.trim())
        : data.amount;
    if (typeof amount !== 'number' || !Number.isFinite(amount)) {
      addError('amount', 'Amount must be a finite number');
    } else if (amount < 0) {
      addError('amount', 'Amount must be a non-negative number');
    } else if (amount > MAX_AMOUNT) {
      addError('amount', `Amount must not exceed ${MAX_AMOUNT}`);
    } else {
      value.amount = Math.round(amount * 100) / 100;
    }
  }

  // currency (optional, defaults to USD)
  if (isBlank(data.currency)) {
    value.currency = DEFAULT_CURRENCY;
  } else if (typeof data.currency !== 'string') {
    addError('currency', 'Currency must be a 3-letter ISO 4217 code');
  } else {
    const currency = data.currency.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency) || !SUPPORTED_CURRENCIES.has(currency)) {
      addError('currency', `Unsupported currency: ${data.currency}`);
    } else {
      value.currency = currency;
    }
  }

  // billingCycle
  if (isBlank(data.billingCycle)) {
    addError('billingCycle', 'Missing required field: billingCycle');
  } else {
    const cycle = normalizeEnum(data.billingCycle, BILLING_CYCLES);
    if (!cycle) {
      addError(
        'billingCycle',
        `Invalid billing cycle. Allowed: ${Object.values(BILLING_CYCLES).join(', ')}`
      );
    } else {
      value.billingCycle = cycle;
    }
  }

  // renewalDate
  if (isBlank(data.renewalDate)) {
    addError('renewalDate', 'Missing required field: renewalDate');
  } else {
    const renewalDate = toDate(data.renewalDate);
    if (!renewalDate) {
      addError('renewalDate', 'renewalDate must be a valid date');
    } else {
      value.renewalDate = renewalDate;
    }
  }

  // isTrial + trialEndsAt
  if (isBlank(data.isTrial)) {
    value.isTrial = false;
  } else {
    const isTrial = toBoolean(data.isTrial);
    if (isTrial === undefined) {
      addError('isTrial', 'isTrial must be a boolean');
    } else {
      value.isTrial = isTrial;
    }
  }

  if (isBlank(data.trialEndsAt)) {
    delete value.trialEndsAt;
    if (value.isTrial === true) {
      addError('trialEndsAt', 'trialEndsAt is required when isTrial is true');
    }
  } else {
    const trialEndsAt = toDate(data.trialEndsAt);
    if (!trialEndsAt) {
      addError('trialEndsAt', 'trialEndsAt must be a valid date');
    } else if (value.isTrial !== true) {
      addError('trialEndsAt', 'trialEndsAt is only allowed when isTrial is true');
    } else {
      value.trialEndsAt = trialEndsAt;
    }
  }

  // optional enums
  const optionalEnums = [
    ['category', SUBSCRIPTION_CATEGORIES, SUBSCRIPTION_CATEGORIES.OTHER],
    ['source', SUBSCRIPTION_SOURCES, SUBSCRIPTION_SOURCES.MANUAL],
    ['status', SUBSCRIPTION_STATUS, SUBSCRIPTION_STATUS.ACTIVE],
  ];
  for (const [field, allowed, fallback] of optionalEnums) {
    if (isBlank(data[field])) {
      value[field] = fallback;
      continue;
    }
    const normalized = normalizeEnum(data[field], allowed);
    if (!normalized) {
      addError(field, `Invalid ${field}. Allowed: ${Object.values(allowed).join(', ')}`);
    } else {
      value[field] = normalized;
    }
  }

  return errors.length > 0
    ? { valid: false, errors, value: null }
    : { valid: true, errors: [], value };
};

/**
 * Backwards-compatible wrapper used by the controller.
 * Returns null when the payload is valid (and normalizes it in place),
 * otherwise the first error message.
 */
export const validateCreateSubscription = (data) => {
  const result = validateSubscriptionPayload(data);
  if (!result.valid) {
    return result.errors[0].message;
  }
  Object.assign(data, result.value);
  return null;
};
