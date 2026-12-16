import {
  BILLING_CYCLES,
  SUBSCRIPTION_CATEGORIES,
  SUBSCRIPTION_SOURCES,
  SUBSCRIPTION_STATUS,
  DEFAULT_CURRENCY,
} from '../constants/subscription.constants.js';

const MAX_NAME_LENGTH = 120;
const MAX_NOTES_LENGTH = 500;

export const SUPPORTED_CURRENCIES = Object.freeze([
  'USD',
  'EUR',
  'GBP',
  'INR',
  'CAD',
  'AUD',
  'JPY',
  'SGD',
  'CHF',
  'CNY',
  'NZD',
  'SEK',
  'NOK',
  'DKK',
  'HKD',
  'KRW',
  'BRL',
  'MXN',
  'AED',
  'ZAR',
]);

const VALID_BILLING_CYCLES = new Set(Object.values(BILLING_CYCLES));
const VALID_CATEGORIES = new Set(Object.values(SUBSCRIPTION_CATEGORIES));
const VALID_SOURCES = new Set(Object.values(SUBSCRIPTION_SOURCES));
const VALID_STATUSES = new Set(Object.values(SUBSCRIPTION_STATUS));
const VALID_CURRENCIES = new Set(SUPPORTED_CURRENCIES);

const ISO_DATE_PREFIX_REGEX = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/;
const DIGITS_ONLY_REGEX = /^\d+$/;

const createError = (field, code, message) => ({ field, code, message });

export const parseValidDate = (value) => {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : new Date(value.getTime());
  }

  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed || DIGITS_ONLY_REGEX.test(trimmed)) {
    return null;
  }

  const isoMatch = ISO_DATE_PREFIX_REGEX.exec(trimmed);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    const calendarCheck = new Date(Date.UTC(year, month - 1, day));

    if (
      calendarCheck.getUTCFullYear() !== year ||
      calendarCheck.getUTCMonth() !== month - 1 ||
      calendarCheck.getUTCDate() !== day
    ) {
      return null;
    }
  }

  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

const normalizeOptionalEnum = ({
  rawValue,
  field,
  allowedSet,
  defaultValue,
  errors,
}) => {
  if (rawValue === undefined || rawValue === null) {
    return defaultValue;
  }

  if (typeof rawValue !== 'string') {
    errors.push(
      createError(
        field,
        'INVALID_TYPE',
        `${field} must be one of: ${Array.from(allowedSet).join(', ')}`
      )
    );
    return undefined;
  }

  const normalized = rawValue.trim().toLowerCase();
  if (!allowedSet.has(normalized)) {
    errors.push(
      createError(
        field,
        'INVALID_ENUM',
        `Invalid ${field}: "${rawValue}". Expected one of: ${Array.from(allowedSet).join(', ')}`
      )
    );
    return undefined;
  }

  return normalized;
};

export const validateAndNormalizeSubscription = (payload) => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {
      valid: false,
      data: null,
      errors: [
        createError(
          'payload',
          'INVALID_PAYLOAD',
          'Subscription payload must be a non-null object'
        ),
      ],
    };
  }

  const errors = [];
  const normalized = {};

  // 1. Vendor / subscription name
  if (payload.name === undefined || payload.name === null) {
    errors.push(createError('name', 'REQUIRED', 'Missing required field: name'));
  } else if (typeof payload.name !== 'string') {
    errors.push(createError('name', 'INVALID_TYPE', 'name must be a non-empty string'));
  } else {
    const trimmedName = payload.name.trim();
    if (!trimmedName) {
      errors.push(createError('name', 'EMPTY_STRING', 'name cannot be empty or whitespace'));
    } else if (trimmedName.length > MAX_NAME_LENGTH) {
      errors.push(
        createError(
          'name',
          'MAX_LENGTH',
          `name cannot exceed ${MAX_NAME_LENGTH} characters`
        )
      );
    } else {
      normalized.name = trimmedName;
    }
  }

  // 2. Amount (allow 0, reject NaN / Infinity / negative / non-number)
  if (payload.amount === undefined || payload.amount === null) {
    errors.push(createError('amount', 'REQUIRED', 'Missing required field: amount'));
  } else if (
    typeof payload.amount !== 'number' ||
    !Number.isFinite(payload.amount) ||
    payload.amount < 0
  ) {
    errors.push(
      createError(
        'amount',
        'INVALID_AMOUNT',
        'Amount must be a finite, non-negative number'
      )
    );
  } else {
    normalized.amount = payload.amount === 0 ? 0 : payload.amount;
  }

  // 3. Currency (default USD, trim + uppercase, check ISO-4217 supported list)
  if (payload.currency === undefined || payload.currency === null) {
    normalized.currency = DEFAULT_CURRENCY;
  } else if (typeof payload.currency !== 'string') {
    errors.push(
      createError('currency', 'INVALID_TYPE', 'currency must be a 3-letter ISO currency code')
    );
  } else {
    const normalizedCurrency = payload.currency.trim().toUpperCase();
    if (!VALID_CURRENCIES.has(normalizedCurrency)) {
      errors.push(
        createError(
          'currency',
          'UNSUPPORTED_CURRENCY',
          `Unsupported currency: "${payload.currency}". Supported codes: ${SUPPORTED_CURRENCIES.join(', ')}`
        )
      );
    } else {
      normalized.currency = normalizedCurrency;
    }
  }

  // 4. Billing cycle (required, trim + lowercase)
  if (payload.billingCycle === undefined || payload.billingCycle === null) {
    errors.push(
      createError('billingCycle', 'REQUIRED', 'Missing required field: billingCycle')
    );
  } else if (typeof payload.billingCycle !== 'string') {
    errors.push(
      createError(
        'billingCycle',
        'INVALID_TYPE',
        `Invalid billing cycle. Expected one of: ${Array.from(VALID_BILLING_CYCLES).join(', ')}`
      )
    );
  } else {
    const normalizedCycle = payload.billingCycle.trim().toLowerCase();
    if (!VALID_BILLING_CYCLES.has(normalizedCycle)) {
      errors.push(
        createError(
          'billingCycle',
          'INVALID_BILLING_CYCLE',
          `Invalid billing cycle: "${payload.billingCycle}". Expected one of: ${Array.from(VALID_BILLING_CYCLES).join(', ')}`
        )
      );
    } else {
      normalized.billingCycle = normalizedCycle;
    }
  }

  // 5. Renewal date (required, valid date)
  if (payload.renewalDate === undefined || payload.renewalDate === null) {
    errors.push(
      createError('renewalDate', 'REQUIRED', 'Missing required field: renewalDate')
    );
  } else {
    const parsedRenewalDate = parseValidDate(payload.renewalDate);
    if (!parsedRenewalDate) {
      errors.push(
        createError('renewalDate', 'INVALID_DATE', 'renewalDate must be a valid date')
      );
    } else {
      normalized.renewalDate = parsedRenewalDate;
    }
  }

  // 6. Trial flag & trialEndsAt
  if (payload.isTrial === undefined || payload.isTrial === null) {
    normalized.isTrial = false;
  } else if (typeof payload.isTrial !== 'boolean') {
    errors.push(createError('isTrial', 'INVALID_TYPE', 'isTrial must be a boolean'));
  } else {
    normalized.isTrial = payload.isTrial;
  }

  if (normalized.isTrial) {
    if (payload.trialEndsAt === undefined || payload.trialEndsAt === null) {
      errors.push(
        createError(
          'trialEndsAt',
          'REQUIRED',
          'trialEndsAt is required when isTrial is true'
        )
      );
    } else {
      const parsedTrialEnd = parseValidDate(payload.trialEndsAt);
      if (!parsedTrialEnd) {
        errors.push(
          createError('trialEndsAt', 'INVALID_DATE', 'trialEndsAt must be a valid date')
        );
      } else {
        normalized.trialEndsAt = parsedTrialEnd;
      }
    }
  } else if (payload.trialEndsAt !== undefined && payload.trialEndsAt !== null) {
    const parsedTrialEnd = parseValidDate(payload.trialEndsAt);
    if (!parsedTrialEnd) {
      errors.push(
        createError('trialEndsAt', 'INVALID_DATE', 'trialEndsAt must be a valid date')
      );
    } else {
      normalized.trialEndsAt = parsedTrialEnd;
    }
  }

  // 7. Optional enums (category, source, status)
  normalized.category = normalizeOptionalEnum({
    rawValue: payload.category,
    field: 'category',
    allowedSet: VALID_CATEGORIES,
    defaultValue: SUBSCRIPTION_CATEGORIES.OTHER,
    errors,
  });

  normalized.source = normalizeOptionalEnum({
    rawValue: payload.source,
    field: 'source',
    allowedSet: VALID_SOURCES,
    defaultValue: SUBSCRIPTION_SOURCES.MANUAL,
    errors,
  });

  normalized.status = normalizeOptionalEnum({
    rawValue: payload.status,
    field: 'status',
    allowedSet: VALID_STATUSES,
    defaultValue: SUBSCRIPTION_STATUS.ACTIVE,
    errors,
  });

  // 8. Optional notes
  if (payload.notes !== undefined && payload.notes !== null) {
    if (typeof payload.notes !== 'string') {
      errors.push(createError('notes', 'INVALID_TYPE', 'notes must be a string'));
    } else {
      const trimmedNotes = payload.notes.trim();
      if (trimmedNotes.length > MAX_NOTES_LENGTH) {
        errors.push(
          createError(
            'notes',
            'MAX_LENGTH',
            `notes cannot exceed ${MAX_NOTES_LENGTH} characters`
          )
        );
      } else {
        normalized.notes = trimmedNotes;
      }
    }
  }

  if (errors.length > 0) {
    return { valid: false, data: null, errors };
  }

  return { valid: true, data: normalized, errors: [] };
};

export const validateCreateSubscription = (data) => {
  const result = validateAndNormalizeSubscription(data);
  if (!result.valid) {
    return result.errors[0].message;
  }

  if (data && typeof data === 'object' && !Object.isFrozen(data) && Object.isExtensible(data)) {
    Object.assign(data, result.data);
  }

  return null;
};