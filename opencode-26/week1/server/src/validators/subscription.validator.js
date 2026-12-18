import {
  BILLING_CYCLES,
  DEFAULT_CURRENCY,
  SUBSCRIPTION_CATEGORIES,
  SUBSCRIPTION_SOURCES,
  SUBSCRIPTION_STATUS,
} from '../constants/subscription.constants.js';

export const SUPPORTED_CURRENCIES = Object.freeze([
  'USD',
  'EUR',
  'GBP',
  'INR',
  'CAD',
  'AUD',
  'JPY',
  'CHF',
  'CNY',
  'SGD',
  'NZD',
  'SEK',
  'NOK',
  'DKK',
  'BRL',
  'MXN',
  'KRW',
  'HKD',
  'AED',
  'ZAR',
]);

const SUPPORTED_CURRENCY_SET = new Set(SUPPORTED_CURRENCIES);
const VALID_BILLING_CYCLES = new Set(Object.values(BILLING_CYCLES));
const VALID_CATEGORIES = new Set(Object.values(SUBSCRIPTION_CATEGORIES));
const VALID_SOURCES = new Set(Object.values(SUBSCRIPTION_SOURCES));
const VALID_STATUSES = new Set(Object.values(SUBSCRIPTION_STATUS));

export const MAX_NAME_LENGTH = 120;
export const MAX_AMOUNT = 1_000_000;
const ISO_DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isBlank = (value) =>
  value === undefined || value === null || (typeof value === 'string' && value.trim() === '');

export const parseValidDate = (value) => {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : new Date(value.getTime());
  }

  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  const dateOnlyMatch = ISO_DATE_ONLY_RE.exec(trimmed);
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]);
    const day = Number(dateOnlyMatch[3]);
    const parsed = new Date(Date.UTC(year, month - 1, day));

    if (
      parsed.getUTCFullYear() !== year ||
      parsed.getUTCMonth() !== month - 1 ||
      parsed.getUTCDate() !== day
    ) {
      return null;
    }

    return parsed;
  }

  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

const normalizeOptionalEnum = (value, fallback) => {
  if (isBlank(value)) {
    return fallback;
  }
  return typeof value === 'string' ? value.trim().toLowerCase() : value;
};

export const normalizeSubscriptionInput = (data) => {
  if (!isPlainObject(data)) {
    return null;
  }

  const normalizedName = typeof data.name === 'string' ? data.name.trim() : data.name;
  const normalizedCurrency = isBlank(data.currency)
    ? DEFAULT_CURRENCY
    : typeof data.currency === 'string'
      ? data.currency.trim().toUpperCase()
      : data.currency;
  const normalizedBillingCycle =
    typeof data.billingCycle === 'string' ? data.billingCycle.trim().toLowerCase() : data.billingCycle;
  const normalizedCategory = normalizeOptionalEnum(data.category, SUBSCRIPTION_CATEGORIES.OTHER);
  const normalizedSource = normalizeOptionalEnum(data.source, SUBSCRIPTION_SOURCES.MANUAL);
  const normalizedStatus = normalizeOptionalEnum(data.status, SUBSCRIPTION_STATUS.ACTIVE);
  const normalizedIsTrial = data.isTrial === undefined || data.isTrial === null ? false : data.isTrial;
  const parsedRenewalDate = parseValidDate(data.renewalDate);
  const hasTrialEndsAt = !isBlank(data.trialEndsAt);
  const parsedTrialEndsAt = hasTrialEndsAt ? parseValidDate(data.trialEndsAt) : undefined;

  const normalized = {
    ...data,
    name: normalizedName,
    amount: data.amount,
    currency: normalizedCurrency,
    billingCycle: normalizedBillingCycle,
    category: normalizedCategory,
    source: normalizedSource,
    status: normalizedStatus,
    renewalDate: parsedRenewalDate ?? data.renewalDate,
    isTrial: normalizedIsTrial,
  };

  if (hasTrialEndsAt) {
    normalized.trialEndsAt = parsedTrialEndsAt ?? data.trialEndsAt;
  } else {
    delete normalized.trialEndsAt;
  }

  return normalized;
};

export const validateAndNormalizeSubscription = (data) => {
  if (!isPlainObject(data)) {
    return {
      valid: false,
      value: null,
      errors: [
        {
          field: 'payload',
          code: 'INVALID_PAYLOAD',
          message: 'Subscription payload must be a JSON object',
        },
      ],
    };
  }

  const errors = [];
  const normalized = normalizeSubscriptionInput(data);

  // Name / vendor validation
  if (typeof normalized.name !== 'string' || normalized.name.length === 0) {
    errors.push({
      field: 'name',
      code: 'REQUIRED',
      message: 'Missing required field: name',
    });
  } else if (normalized.name.length > MAX_NAME_LENGTH) {
    errors.push({
      field: 'name',
      code: 'MAX_LENGTH',
      message: `Name must be at most ${MAX_NAME_LENGTH} characters`,
    });
  }

  // Amount validation (explicitly allows 0 for free/trial plans)
  if (data.amount === undefined || data.amount === null || data.amount === '') {
    errors.push({
      field: 'amount',
      code: 'REQUIRED',
      message: 'Missing required field: amount',
    });
  } else if (
    typeof normalized.amount !== 'number' ||
    !Number.isFinite(normalized.amount) ||
    normalized.amount < 0
  ) {
    errors.push({
      field: 'amount',
      code: 'INVALID_AMOUNT',
      message: 'Amount must be a finite non-negative number',
    });
  } else if (normalized.amount > MAX_AMOUNT) {
    errors.push({
      field: 'amount',
      code: 'AMOUNT_OUT_OF_RANGE',
      message: `Amount must not exceed ${MAX_AMOUNT}`,
    });
  }

  // Currency validation
  if (
    typeof normalized.currency !== 'string' ||
    !SUPPORTED_CURRENCY_SET.has(normalized.currency)
  ) {
    errors.push({
      field: 'currency',
      code: 'UNSUPPORTED_CURRENCY',
      message: `Unsupported currency: ${String(data.currency)}. Supported currencies: ${SUPPORTED_CURRENCIES.join(', ')}`,
    });
  }

  // Billing cycle validation
  if (isBlank(data.billingCycle)) {
    errors.push({
      field: 'billingCycle',
      code: 'REQUIRED',
      message: 'Missing required field: billingCycle',
    });
  } else if (
    typeof normalized.billingCycle !== 'string' ||
    !VALID_BILLING_CYCLES.has(normalized.billingCycle)
  ) {
    errors.push({
      field: 'billingCycle',
      code: 'INVALID_BILLING_CYCLE',
      message: `Invalid billing cycle. Must be one of: ${Object.values(BILLING_CYCLES).join(', ')}`,
    });
  }

  // Renewal date validation
  if (isBlank(data.renewalDate)) {
    errors.push({
      field: 'renewalDate',
      code: 'REQUIRED',
      message: 'Missing required field: renewalDate',
    });
  } else if (
    !(normalized.renewalDate instanceof Date) ||
    Number.isNaN(normalized.renewalDate.getTime())
  ) {
    errors.push({
      field: 'renewalDate',
      code: 'INVALID_DATE',
      message: 'Invalid renewalDate: must be a valid calendar date or ISO-8601 timestamp',
    });
  }

  // Trial flag and trialEndsAt validation
  if (typeof normalized.isTrial !== 'boolean') {
    errors.push({
      field: 'isTrial',
      code: 'INVALID_TYPE',
      message: 'isTrial must be a boolean',
    });
  } else if (normalized.isTrial) {
    if (isBlank(data.trialEndsAt)) {
      errors.push({
        field: 'trialEndsAt',
        code: 'REQUIRED',
        message: 'trialEndsAt is required when isTrial is true',
      });
    } else if (
      !(normalized.trialEndsAt instanceof Date) ||
      Number.isNaN(normalized.trialEndsAt.getTime())
    ) {
      errors.push({
        field: 'trialEndsAt',
        code: 'INVALID_DATE',
        message: 'Invalid trialEndsAt: must be a valid calendar date or ISO-8601 timestamp',
      });
    }
  } else if (
    !isBlank(data.trialEndsAt) &&
    (!(normalized.trialEndsAt instanceof Date) || Number.isNaN(normalized.trialEndsAt.getTime()))
  ) {
    errors.push({
      field: 'trialEndsAt',
      code: 'INVALID_DATE',
      message: 'Invalid trialEndsAt: must be a valid calendar date or ISO-8601 timestamp',
    });
  }

  // Optional enum validations
  if (
    typeof normalized.category !== 'string' ||
    !VALID_CATEGORIES.has(normalized.category)
  ) {
    errors.push({
      field: 'category',
      code: 'INVALID_CATEGORY',
      message: `Invalid category. Must be one of: ${Object.values(SUBSCRIPTION_CATEGORIES).join(', ')}`,
    });
  }

  if (typeof normalized.source !== 'string' || !VALID_SOURCES.has(normalized.source)) {
    errors.push({
      field: 'source',
      code: 'INVALID_SOURCE',
      message: `Invalid source. Must be one of: ${Object.values(SUBSCRIPTION_SOURCES).join(', ')}`,
    });
  }

  if (typeof normalized.status !== 'string' || !VALID_STATUSES.has(normalized.status)) {
    errors.push({
      field: 'status',
      code: 'INVALID_STATUS',
      message: `Invalid status. Must be one of: ${Object.values(SUBSCRIPTION_STATUS).join(', ')}`,
    });
  }

  if (errors.length > 0) {
    return {
      valid: false,
      value: null,
      errors,
    };
  }

  return {
    valid: true,
    value: normalized,
    errors: [],
  };
};

export const validateSubscriptionPayload = validateAndNormalizeSubscription;
export const validateSubscriptionInput = validateAndNormalizeSubscription;

export const validateCreateSubscription = (data) => {
  const result = validateAndNormalizeSubscription(data);
  return result.valid ? null : result.errors[0].message;
};
