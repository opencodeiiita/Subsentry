import {
  BILLING_CYCLES,
  DEFAULT_CURRENCY,
  SUBSCRIPTION_CATEGORIES,
  SUBSCRIPTION_SOURCES,
  SUBSCRIPTION_STATUS,
} from '../constants/subscription.constants.js';

export const MAX_NAME_LENGTH = 120;
export const MAX_AMOUNT = 1_000_000;

const BILLING_CYCLE_VALUES = new Set(Object.values(BILLING_CYCLES));
const CATEGORY_VALUES = new Set(Object.values(SUBSCRIPTION_CATEGORIES));
const SOURCE_VALUES = new Set(Object.values(SUBSCRIPTION_SOURCES));
const STATUS_VALUES = new Set(Object.values(SUBSCRIPTION_STATUS));

const FALLBACK_CURRENCIES = [
  'USD',
  'INR',
  'EUR',
  'GBP',
  'JPY',
  'CAD',
  'AUD',
  'SGD',
  'CHF',
  'CNY',
  'HKD',
  'NZD',
  'SEK',
  'NOK',
  'DKK',
  'AED',
  'SAR',
  'KRW',
  'BRL',
  'MXN',
];

const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:([T\s])(.+))?$/;
const ISO_TIME_SUFFIX_RE = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?$/i;
const CURRENCY_CODE_RE = /^[A-Z]{3}$/;
const MIN_VALID_YEAR = 1970;
const MAX_VALID_YEAR = 2100;
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/g;

function buildSupportedCurrencies() {
  if (typeof Intl !== 'undefined' && typeof Intl.supportedValuesOf === 'function') {
    try {
      return new Set(Intl.supportedValuesOf('currency').map((code) => code.toUpperCase()));
    } catch {
      return new Set(FALLBACK_CURRENCIES);
    }
  }
  return new Set(FALLBACK_CURRENCIES);
}

export const SUPPORTED_CURRENCIES = buildSupportedCurrencies();

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || value instanceof Date) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function normalizeWhitespace(value) {
  return value.replace(CONTROL_CHARS_RE, ' ').trim().replace(/\s+/g, ' ');
}

function roundAmount(value) {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function parseValidDate(value) {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      return null;
    }
    const year = value.getUTCFullYear();
    if (year < MIN_VALID_YEAR || year > MAX_VALID_YEAR) {
      return null;
    }
    return new Date(value.getTime());
  }

  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  const match = ISO_DATE_PREFIX_RE.exec(trimmed);
  if (!match) {
    return null;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hasTime = Boolean(match[4]);

  if (year < MIN_VALID_YEAR || year > MAX_VALID_YEAR || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }

  // Verify calendar accuracy so JS Date does not silently roll invalid dates like 2026-02-30 forward
  const utcDate = new Date(Date.UTC(year, month - 1, day));
  if (
    utcDate.getUTCFullYear() !== year ||
    utcDate.getUTCMonth() !== month - 1 ||
    utcDate.getUTCDate() !== day
  ) {
    return null;
  }

  if (!hasTime) {
    return utcDate;
  }

  const timePart = (match[5] || '').trim();
  if (!ISO_TIME_SUFFIX_RE.test(timePart)) {
    return null;
  }

  const normalizedIso = `${match[1]}-${match[2]}-${match[3]}T${timePart}`;
  const parsed = new Date(normalizedIso);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }

  const utcYear = parsed.getUTCFullYear();
  if (utcYear < MIN_VALID_YEAR || utcYear > MAX_VALID_YEAR) {
    return null;
  }

  return parsed;
}

function validateEnumField({ raw, field, allowedValues, required = false, defaultValue, errors }) {
  if (raw === undefined || raw === null) {
    if (required) {
      errors.push({
        field,
        code: 'REQUIRED',
        message: `Missing required field: ${field}`,
      });
      return undefined;
    }
    return defaultValue;
  }

  if (typeof raw !== 'string') {
    errors.push({
      field,
      code: 'INVALID_TYPE',
      message: `${field} must be a string`,
    });
    return undefined;
  }

  const normalized = raw.trim().toLowerCase();
  if (!normalized) {
    if (required) {
      errors.push({
        field,
        code: 'REQUIRED',
        message: `Missing required field: ${field}`,
      });
    } else {
      errors.push({
        field,
        code: 'INVALID_ENUM',
        message: `Invalid ${field}. Allowed values: ${Array.from(allowedValues).join(', ')}`,
      });
    }
    return undefined;
  }

  if (!allowedValues.has(normalized)) {
    errors.push({
      field,
      code: 'INVALID_ENUM',
      message: `Invalid ${field}. Allowed values: ${Array.from(allowedValues).join(', ')}`,
    });
    return undefined;
  }

  return normalized;
}

export function normalizeSubscriptionInput(data) {
  if (!isPlainObject(data)) {
    return null;
  }

  const normalized = {
    name: typeof data.name === 'string' ? normalizeWhitespace(data.name) : data.name,
    amount:
      typeof data.amount === 'number' && Number.isFinite(data.amount)
        ? roundAmount(data.amount)
        : data.amount,
    currency:
      data.currency === undefined || data.currency === null
        ? DEFAULT_CURRENCY
        : typeof data.currency === 'string'
          ? data.currency.trim().toUpperCase()
          : data.currency,
    billingCycle:
      typeof data.billingCycle === 'string'
        ? data.billingCycle.trim().toLowerCase()
        : data.billingCycle,
    category:
      data.category === undefined || data.category === null
        ? SUBSCRIPTION_CATEGORIES.OTHER
        : typeof data.category === 'string'
          ? data.category.trim().toLowerCase()
          : data.category,
    renewalDate: data.renewalDate,
    isTrial: data.isTrial === undefined || data.isTrial === null ? false : data.isTrial,
    source:
      data.source === undefined || data.source === null
        ? SUBSCRIPTION_SOURCES.MANUAL
        : typeof data.source === 'string'
          ? data.source.trim().toLowerCase()
          : data.source,
    status:
      data.status === undefined || data.status === null
        ? SUBSCRIPTION_STATUS.ACTIVE
        : typeof data.status === 'string'
          ? data.status.trim().toLowerCase()
          : data.status,
  };

  const hasTrialEndsAt =
    data.trialEndsAt !== undefined &&
    data.trialEndsAt !== null &&
    !(typeof data.trialEndsAt === 'string' && data.trialEndsAt.trim() === '');

  if (hasTrialEndsAt) {
    normalized.trialEndsAt = data.trialEndsAt;
  }

  return normalized;
}

export function validateSubscriptionInput(data) {
  if (!isPlainObject(data)) {
    return {
      valid: false,
      errors: [
        {
          field: 'body',
          code: 'INVALID_PAYLOAD',
          message: 'Request body must be a plain object',
        },
      ],
      data: null,
    };
  }

  const errors = [];

  // Vendor name
  let normalizedName;
  if (data.name === undefined || data.name === null) {
    errors.push({
      field: 'name',
      code: 'REQUIRED',
      message: 'Missing required field: name',
    });
  } else if (typeof data.name !== 'string') {
    errors.push({
      field: 'name',
      code: 'INVALID_TYPE',
      message: 'Vendor name must be a string',
    });
  } else {
    normalizedName = normalizeWhitespace(data.name);
    if (!normalizedName) {
      errors.push({
        field: 'name',
        code: 'REQUIRED',
        message: 'Vendor name cannot be empty',
      });
    } else if (normalizedName.length > MAX_NAME_LENGTH) {
      errors.push({
        field: 'name',
        code: 'MAX_LENGTH',
        message: `Vendor name must not exceed ${MAX_NAME_LENGTH} characters`,
      });
    }
  }

  // Amount (0 is valid for free plans and trials)
  let normalizedAmount;
  if (data.amount === undefined || data.amount === null) {
    errors.push({
      field: 'amount',
      code: 'REQUIRED',
      message: 'Missing required field: amount',
    });
  } else if (typeof data.amount !== 'number' || !Number.isFinite(data.amount)) {
    errors.push({
      field: 'amount',
      code: 'INVALID_AMOUNT',
      message: 'Amount must be a finite number',
    });
  } else if (data.amount < 0) {
    errors.push({
      field: 'amount',
      code: 'NEGATIVE_AMOUNT',
      message: 'Amount must be a non-negative number',
    });
  } else if (data.amount > MAX_AMOUNT) {
    errors.push({
      field: 'amount',
      code: 'AMOUNT_TOO_LARGE',
      message: `Amount must not exceed ${MAX_AMOUNT}`,
    });
  } else {
    normalizedAmount = roundAmount(data.amount);
  }

  // Currency (ISO-4217 3-letter code, defaults to USD)
  let normalizedCurrency = DEFAULT_CURRENCY;
  if (data.currency !== undefined && data.currency !== null) {
    if (typeof data.currency !== 'string') {
      errors.push({
        field: 'currency',
        code: 'INVALID_TYPE',
        message: 'Currency must be a 3-letter ISO-4217 string',
      });
    } else {
      normalizedCurrency = data.currency.trim().toUpperCase();
      if (!CURRENCY_CODE_RE.test(normalizedCurrency) || !SUPPORTED_CURRENCIES.has(normalizedCurrency)) {
        errors.push({
          field: 'currency',
          code: 'INVALID_CURRENCY',
          message: `Unsupported currency code: ${data.currency}`,
        });
      }
    }
  }

  // Enums
  const normalizedBillingCycle = validateEnumField({
    raw: data.billingCycle,
    field: 'billingCycle',
    allowedValues: BILLING_CYCLE_VALUES,
    required: true,
    errors,
  });

  const normalizedCategory = validateEnumField({
    raw: data.category,
    field: 'category',
    allowedValues: CATEGORY_VALUES,
    defaultValue: SUBSCRIPTION_CATEGORIES.OTHER,
    errors,
  });

  const normalizedSource = validateEnumField({
    raw: data.source,
    field: 'source',
    allowedValues: SOURCE_VALUES,
    defaultValue: SUBSCRIPTION_SOURCES.MANUAL,
    errors,
  });

  const normalizedStatus = validateEnumField({
    raw: data.status,
    field: 'status',
    allowedValues: STATUS_VALUES,
    defaultValue: SUBSCRIPTION_STATUS.ACTIVE,
    errors,
  });

  // Renewal date
  let normalizedRenewalDate;
  if (data.renewalDate === undefined || data.renewalDate === null || data.renewalDate === '') {
    errors.push({
      field: 'renewalDate',
      code: 'REQUIRED',
      message: 'Missing required field: renewalDate',
    });
  } else {
    normalizedRenewalDate = parseValidDate(data.renewalDate);
    if (!normalizedRenewalDate) {
      errors.push({
        field: 'renewalDate',
        code: 'INVALID_DATE',
        message: 'Invalid renewalDate; expected a valid ISO date',
      });
    }
  }

  // Trial flag and trial end date
  let normalizedIsTrial = false;
  if (data.isTrial !== undefined && data.isTrial !== null) {
    if (typeof data.isTrial !== 'boolean') {
      errors.push({
        field: 'isTrial',
        code: 'INVALID_TYPE',
        message: 'isTrial must be a boolean',
      });
    } else {
      normalizedIsTrial = data.isTrial;
    }
  }

  let normalizedTrialEndsAt;
  const hasTrialEndsAt =
    data.trialEndsAt !== undefined &&
    data.trialEndsAt !== null &&
    !(typeof data.trialEndsAt === 'string' && data.trialEndsAt.trim() === '');

  if (normalizedIsTrial) {
    if (!hasTrialEndsAt) {
      errors.push({
        field: 'trialEndsAt',
        code: 'REQUIRED',
        message: 'trialEndsAt is required when isTrial is true',
      });
    } else {
      normalizedTrialEndsAt = parseValidDate(data.trialEndsAt);
      if (!normalizedTrialEndsAt) {
        errors.push({
          field: 'trialEndsAt',
          code: 'INVALID_DATE',
          message: 'Invalid trialEndsAt; expected a valid ISO date',
        });
      }
    }
  } else if (hasTrialEndsAt && typeof data.isTrial !== 'boolean' && data.isTrial !== undefined && data.isTrial !== null) {
    // Wait on non-boolean isTrial; do not cascade trialEndsAt error unnecessarily
  } else if (hasTrialEndsAt) {
    errors.push({
      field: 'trialEndsAt',
      code: 'UNEXPECTED_TRIAL_END',
      message: 'trialEndsAt cannot be set when isTrial is false',
    });
  }

  if (errors.length > 0) {
    return {
      valid: false,
      errors,
      data: null,
    };
  }

  const normalizedData = {
    name: normalizedName,
    amount: normalizedAmount,
    currency: normalizedCurrency,
    billingCycle: normalizedBillingCycle,
    category: normalizedCategory,
    renewalDate: normalizedRenewalDate,
    isTrial: normalizedIsTrial,
    source: normalizedSource,
    status: normalizedStatus,
  };

  if (normalizedTrialEndsAt) {
    normalizedData.trialEndsAt = normalizedTrialEndsAt;
  }

  return {
    valid: true,
    errors: [],
    data: normalizedData,
  };
}

export const validateSubscriptionPayload = (data) => {
  const result = validateSubscriptionInput(data);
  return {
    value: result.data,
    errors: result.errors,
  };
};

export function validateSubscriptionUpdateInput(data) {
  if (!isPlainObject(data)) {
    return {
      valid: false,
      errors: [
        {
          field: 'body',
          code: 'INVALID_PAYLOAD',
          message: 'Request body must be a plain object',
        },
      ],
      data: null,
    };
  }

  const errors = [];
  const normalizedData = {};

  if (data.name !== undefined) {
    if (data.name === null || typeof data.name !== 'string') {
      errors.push({
        field: 'name',
        code: data.name === null ? 'REQUIRED' : 'INVALID_TYPE',
        message: data.name === null ? 'Vendor name cannot be empty' : 'Vendor name must be a string',
      });
    } else {
      const normalizedName = normalizeWhitespace(data.name);
      if (!normalizedName) {
        errors.push({
          field: 'name',
          code: 'REQUIRED',
          message: 'Vendor name cannot be empty',
        });
      } else if (normalizedName.length > MAX_NAME_LENGTH) {
        errors.push({
          field: 'name',
          code: 'MAX_LENGTH',
          message: `Vendor name must not exceed ${MAX_NAME_LENGTH} characters`,
        });
      } else {
        normalizedData.name = normalizedName;
      }
    }
  }

  if (data.amount !== undefined) {
    if (data.amount === null || typeof data.amount !== 'number' || !Number.isFinite(data.amount)) {
      errors.push({
        field: 'amount',
        code: 'INVALID_AMOUNT',
        message: 'Amount must be a finite number',
      });
    } else if (data.amount < 0) {
      errors.push({
        field: 'amount',
        code: 'NEGATIVE_AMOUNT',
        message: 'Amount must be a non-negative number',
      });
    } else if (data.amount > MAX_AMOUNT) {
      errors.push({
        field: 'amount',
        code: 'AMOUNT_TOO_LARGE',
        message: `Amount must not exceed ${MAX_AMOUNT}`,
      });
    } else {
      normalizedData.amount = roundAmount(data.amount);
    }
  }

  if (data.currency !== undefined) {
    if (typeof data.currency !== 'string') {
      errors.push({
        field: 'currency',
        code: 'INVALID_TYPE',
        message: 'Currency must be a 3-letter ISO-4217 string',
      });
    } else {
      const normalizedCurrency = data.currency.trim().toUpperCase();
      if (!CURRENCY_CODE_RE.test(normalizedCurrency) || !SUPPORTED_CURRENCIES.has(normalizedCurrency)) {
        errors.push({
          field: 'currency',
          code: 'INVALID_CURRENCY',
          message: `Unsupported currency code: ${data.currency}`,
        });
      } else {
        normalizedData.currency = normalizedCurrency;
      }
    }
  }

  if (data.billingCycle !== undefined) {
    const val = validateEnumField({
      raw: data.billingCycle,
      field: 'billingCycle',
      allowedValues: BILLING_CYCLE_VALUES,
      required: true,
      errors,
    });
    if (val !== undefined) normalizedData.billingCycle = val;
  }

  if (data.category !== undefined) {
    const val = validateEnumField({
      raw: data.category,
      field: 'category',
      allowedValues: CATEGORY_VALUES,
      required: false,
      errors,
    });
    if (val !== undefined) normalizedData.category = val;
  }

  if (data.source !== undefined) {
    const val = validateEnumField({
      raw: data.source,
      field: 'source',
      allowedValues: SOURCE_VALUES,
      required: false,
      errors,
    });
    if (val !== undefined) normalizedData.source = val;
  }

  if (data.status !== undefined) {
    const val = validateEnumField({
      raw: data.status,
      field: 'status',
      allowedValues: STATUS_VALUES,
      required: false,
      errors,
    });
    if (val !== undefined) normalizedData.status = val;
  }

  if (data.renewalDate !== undefined) {
    const parsedRenewal = parseValidDate(data.renewalDate);
    if (!parsedRenewal) {
      errors.push({
        field: 'renewalDate',
        code: 'INVALID_DATE',
        message: 'Invalid renewalDate; expected a valid ISO date',
      });
    } else {
      normalizedData.renewalDate = parsedRenewal;
    }
  }

  if (data.isTrial !== undefined) {
    if (typeof data.isTrial !== 'boolean') {
      errors.push({
        field: 'isTrial',
        code: 'INVALID_TYPE',
        message: 'isTrial must be a boolean',
      });
    } else {
      normalizedData.isTrial = data.isTrial;
    }
  }

  const hasTrialEndsAt =
    data.trialEndsAt !== undefined &&
    data.trialEndsAt !== null &&
    !(typeof data.trialEndsAt === 'string' && data.trialEndsAt.trim() === '');

  if (data.isTrial === false && hasTrialEndsAt) {
    errors.push({
      field: 'trialEndsAt',
      code: 'UNEXPECTED_TRIAL_END',
      message: 'trialEndsAt cannot be set when isTrial is false',
    });
  } else if (data.isTrial === true && !hasTrialEndsAt && data.trialEndsAt !== undefined) {
    errors.push({
      field: 'trialEndsAt',
      code: 'REQUIRED',
      message: 'trialEndsAt is required when isTrial is true',
    });
  } else if (hasTrialEndsAt) {
    const parsedTrialEnd = parseValidDate(data.trialEndsAt);
    if (!parsedTrialEnd) {
      errors.push({
        field: 'trialEndsAt',
        code: 'INVALID_DATE',
        message: 'Invalid trialEndsAt; expected a valid ISO date',
      });
    } else {
      normalizedData.trialEndsAt = parsedTrialEnd;
    }
  }

  if (errors.length === 0 && Object.keys(normalizedData).length === 0) {
    errors.push({
      field: 'body',
      code: 'NO_UPDATES',
      message: 'At least one valid subscription field must be provided for update',
    });
  }

  if (errors.length > 0) {
    return {
      valid: false,
      errors,
      data: null,
    };
  }

  return {
    valid: true,
    errors: [],
    data: normalizedData,
  };
}

export const validateCreateSubscription = (data) => {
  const result = validateSubscriptionInput(data);
  if (!result.valid) {
    return result.errors[0].message;
  }

  Object.assign(data, result.data);
  return null;
};
