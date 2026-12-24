import { SUBSCRIPTION_STATUS } from '../constants/subscription.constants.js';

export const DEFAULT_DISPLAY_CURRENCY = 'USD';
export const DEFAULT_FX_RATE_TIMESTAMP = '2026-12-23T00:00:00.000Z';
export const DEFAULT_FX_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const FX_FETCH_TIMEOUT_MS = 3000;

/**
 * Reference USD-based FX rates (units of currency per 1 USD).
 * Static fallback table used when live FX API is unconfigured or unavailable.
 */
export const DEFAULT_FX_RATES = Object.freeze({
  USD: 1,
  INR: 83,
  EUR: 0.92,
  GBP: 0.78,
  CAD: 1.38,
  AUD: 1.54,
  JPY: 155,
  SGD: 1.34,
});

export const SUPPORTED_CURRENCIES = Object.freeze(Object.keys(DEFAULT_FX_RATES));

let fxCache = null;

/**
 * Round a monetary amount safely to 2 decimal places without NaN/-0 artifacts.
 */
export function roundMoney(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  const rounded = Math.round((num + Number.EPSILON) * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Validate and sanitize a user-provided currency rate map (e.g. from FX_RATES_JSON or API).
 */
function sanitizeRates(candidate) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return null;
  }

  const sanitized = { USD: 1 };
  let validCount = 0;

  for (const [rawCode, rawRate] of Object.entries(candidate)) {
    const code = String(rawCode || '').trim().toUpperCase();
    const rate = Number(rawRate);
    if (/^[A-Z]{3}$/.test(code) && Number.isFinite(rate) && rate > 0) {
      sanitized[code] = rate;
      validCount++;
    }
  }

  return validCount > 0 ? sanitized : null;
}

/**
 * Build the active static/env-configured FX table.
 * Supports optional FX_RATES_JSON and FX_RATES_UPDATED_AT environment overrides.
 */
export function getConfiguredStaticFxSnapshot() {
  let rates = { ...DEFAULT_FX_RATES };
  let source = 'static';
  let rateTimestamp = process.env.FX_RATES_UPDATED_AT?.trim() || DEFAULT_FX_RATE_TIMESTAMP;

  const rawJson = process.env.FX_RATES_JSON;
  if (rawJson && rawJson.trim()) {
    try {
      const parsed = JSON.parse(rawJson);
      const valid = sanitizeRates(parsed);
      if (valid) {
        rates = { ...DEFAULT_FX_RATES, ...valid };
        source = 'configured';
      }
    } catch {
      // Ignore malformed env config and keep safe static defaults
    }
  }

  // Ensure rateTimestamp is a valid ISO string
  const parsedDate = new Date(rateTimestamp);
  if (Number.isNaN(parsedDate.getTime())) {
    rateTimestamp = DEFAULT_FX_RATE_TIMESTAMP;
  } else {
    rateTimestamp = parsedDate.toISOString();
  }

  return {
    baseCurrency: 'USD',
    rates,
    rateTimestamp,
    source,
    isEstimated: true,
  };
}

/**
 * Clear in-memory FX cache (primarily useful in unit tests).
 */
export function clearFxCache() {
  fxCache = null;
}

/**
 * Returns the active FX snapshot. Uses an optional cached live FX endpoint when
 * FX_RATES_API_URL is configured; otherwise returns the dated static fallback table.
 */
export async function getFxSnapshot({
  fetchImpl = globalThis.fetch,
  now = Date.now(),
  cacheTtlMs = DEFAULT_FX_CACHE_TTL_MS,
  apiUrl = process.env.FX_RATES_API_URL?.trim() || '',
} = {}) {
  const staticFallback = getConfiguredStaticFxSnapshot();

  if (!apiUrl || typeof fetchImpl !== 'function') {
    return staticFallback;
  }

  if (fxCache && fxCache.apiUrl === apiUrl && now - fxCache.cachedAt < cacheTtlMs) {
    return fxCache.snapshot;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FX_FETCH_TIMEOUT_MS);

  try {
    const response = await fetchImpl(apiUrl, { signal: controller.signal });
    if (!response.ok) {
      return staticFallback;
    }

    const payload = await response.json();
    const rawRates = payload?.rates || payload?.conversion_rates;
    const validRates = sanitizeRates(rawRates);
    if (!validRates) {
      return staticFallback;
    }

    const ts = payload?.time_last_update_utc || payload?.date;
    const parsedTs = ts ? new Date(ts) : new Date(now);
    const rateTimestamp = Number.isNaN(parsedTs.getTime())
      ? new Date(now).toISOString()
      : parsedTs.toISOString();

    const snapshot = {
      baseCurrency: 'USD',
      rates: { ...staticFallback.rates, ...validRates },
      rateTimestamp,
      source: 'live',
      isEstimated: false,
    };

    fxCache = { apiUrl, cachedAt: now, snapshot };
    return snapshot;
  } catch {
    return staticFallback;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Normalize a currency code against the active rates map.
 */
export function normalizeCurrencyCode(rawCode, rates = DEFAULT_FX_RATES) {
  const cleaned =
    typeof rawCode === 'string' && rawCode.trim()
      ? rawCode.trim().toUpperCase()
      : DEFAULT_DISPLAY_CURRENCY;

  const isSupported = Object.prototype.hasOwnProperty.call(rates, cleaned) && rates[cleaned] > 0;
  return { code: cleaned, isSupported };
}

/**
 * Convert an amount from one currency to another via USD pivot.
 * Never returns NaN; unsupported currencies fall back gracefully with warning metadata.
 */
export function convertAmount(amount, fromCurrency, toCurrency, rates = DEFAULT_FX_RATES) {
  const numericAmount = Number(amount);
  const safeAmount = Number.isFinite(numericAmount) ? numericAmount : 0;

  const from = normalizeCurrencyCode(fromCurrency, rates);
  const to = normalizeCurrencyCode(toCurrency, rates);

  if (from.code === to.code && from.isSupported && to.isSupported) {
    return {
      amount: roundMoney(safeAmount),
      rawAmount: safeAmount,
      fromCurrency: from.code,
      toCurrency: to.code,
      rateUsed: 1,
      converted: false,
      isSupported: true,
      warning: null,
    };
  }

  if (!from.isSupported || !to.isSupported) {
    const missing = !from.isSupported ? from.code : to.code;
    return {
      amount: roundMoney(safeAmount),
      rawAmount: safeAmount,
      fromCurrency: from.code,
      toCurrency: to.code,
      rateUsed: 1,
      converted: false,
      isSupported: false,
      warning: `Unsupported currency code: ${missing}`,
    };
  }

  const rateUsed = rates[to.code] / rates[from.code];
  const convertedRaw = safeAmount * rateUsed;

  return {
    amount: roundMoney(convertedRaw),
    rawAmount: convertedRaw,
    fromCurrency: from.code,
    toCurrency: to.code,
    rateUsed: Math.round(rateUsed * 1e6) / 1e6,
    converted: true,
    isSupported: true,
    warning: null,
  };
}

/**
 * Convert a subscription's billing amount into its normalized monthly cost.
 */
export function toMonthlyAmount(amount, billingCycle) {
  const numeric = Number(amount);
  if (!Number.isFinite(numeric) || numeric < 0) return 0;

  switch (String(billingCycle || '').toLowerCase()) {
    case 'yearly':
      return numeric / 12;
    case 'weekly':
      return numeric * 4;
    case 'monthly':
    default:
      return numeric;
  }
}

/**
 * Build complete multi-currency analytics payload from a list of user subscriptions.
 * Preserves native per-currency totals in `byCurrency` while normalizing overview,
 * category breakdown, and 6-month trend series into `displayCurrency`.
 */
export function buildCurrencyAnalytics(
  subscriptions = [],
  {
    displayCurrency = DEFAULT_DISPLAY_CURRENCY,
    fxSnapshot = getConfiguredStaticFxSnapshot(),
    now = new Date(),
  } = {}
) {
  const rates = fxSnapshot?.rates || DEFAULT_FX_RATES;
  const requestedDisplay = normalizeCurrencyCode(displayCurrency, rates);
  const targetCurrency = requestedDisplay.isSupported
    ? requestedDisplay.code
    : DEFAULT_DISPLAY_CURRENCY;
  const unsupportedDisplayCurrency = !requestedDisplay.isSupported ? requestedDisplay.code : null;

  const nonCancelled = Array.isArray(subscriptions)
    ? subscriptions.filter((sub) => sub && sub.status !== SUBSCRIPTION_STATUS.CANCELLED)
    : [];

  let totalMonthlyConverted = 0;
  let activeCount = 0;
  let trialCount = 0;
  let hasMixedCurrencies = false;

  const distinctNativeCurrencies = new Set();
  const unsupportedCurrencies = new Set();
  const byCurrencyMap = new Map();
  const categoryMap = new Map();
  const normalizedSubs = [];

  for (const sub of nonCancelled) {
    if (sub.status === SUBSCRIPTION_STATUS.ACTIVE) activeCount++;
    if (sub.isTrial) trialCount++;

    const rawCurrency = sub.currency || DEFAULT_DISPLAY_CURRENCY;
    const normCurrency = normalizeCurrencyCode(rawCurrency, rates);
    distinctNativeCurrencies.add(normCurrency.code);

    if (!normCurrency.isSupported) {
      unsupportedCurrencies.add(normCurrency.code);
    }

    const nativeMonthly = toMonthlyAmount(sub.amount, sub.billingCycle);
    const nativeYearly = nativeMonthly * 12;

    const conversion = convertAmount(nativeMonthly, normCurrency.code, targetCurrency, rates);
    if (conversion.converted) {
      hasMixedCurrencies = true;
    }

    // Track exact native totals per currency
    const currEntry = byCurrencyMap.get(normCurrency.code) || {
      currency: normCurrency.code,
      monthlyTotal: 0,
      yearlyTotal: 0,
      convertedMonthlyTotal: 0,
      convertedYearlyTotal: 0,
      count: 0,
      isSupported: normCurrency.isSupported,
    };
    currEntry.monthlyTotal += nativeMonthly;
    currEntry.yearlyTotal += nativeYearly;
    currEntry.convertedMonthlyTotal += conversion.rawAmount;
    currEntry.convertedYearlyTotal += conversion.rawAmount * 12;
    currEntry.count += 1;
    byCurrencyMap.set(normCurrency.code, currEntry);

    totalMonthlyConverted += conversion.rawAmount;

    // Category breakdown (active & paused, matching existing overview semantics)
    const categoryKey = sub.category || 'other';
    const catEntry = categoryMap.get(categoryKey) || {
      category: categoryKey,
      count: 0,
      spend: 0,
      currencies: new Set(),
    };
    catEntry.count += 1;
    catEntry.spend += conversion.rawAmount;
    catEntry.currencies.add(normCurrency.code);
    categoryMap.set(categoryKey, catEntry);

    normalizedSubs.push({
      createdAt: sub.createdAt ? new Date(sub.createdAt) : now,
      monthlyConverted: conversion.rawAmount,
    });
  }

  if (distinctNativeCurrencies.size > 1) {
    hasMixedCurrencies = true;
  }

  const monthlySpend = roundMoney(totalMonthlyConverted);
  const yearlySpend = roundMoney(totalMonthlyConverted * 12);

  const byCurrency = Array.from(byCurrencyMap.values())
    .map((entry) => ({
      currency: entry.currency,
      monthlyTotal: roundMoney(entry.monthlyTotal),
      yearlyTotal: roundMoney(entry.yearlyTotal),
      convertedMonthlyTotal: roundMoney(entry.convertedMonthlyTotal),
      convertedYearlyTotal: roundMoney(entry.convertedYearlyTotal),
      count: entry.count,
      isSupported: entry.isSupported,
    }))
    .sort((a, b) => b.count - a.count || a.currency.localeCompare(b.currency));

  const categories = Array.from(categoryMap.values())
    .map((cat) => {
      const spend = roundMoney(cat.spend);
      return {
        category: cat.category,
        count: cat.count,
        spend,
        percentage: monthlySpend > 0 ? Math.round((spend / monthlySpend) * 100) : 0,
        hasMixedCurrencies: cat.currencies.size > 1,
      };
    })
    .sort((a, b) => b.spend - a.spend)
    .slice(0, 5);

  // 6-month spending trend normalized into displayCurrency
  const trendSeries = [];
  for (let i = 5; i >= 0; i--) {
    const monthStart = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const monthEnd = new Date(now.getFullYear(), now.getMonth() - i + 1, 0, 23, 59, 59, 999);
    const monthName = monthStart.toLocaleString('en-US', { month: 'short' });

    const monthSpend = normalizedSubs.reduce((sum, item) => {
      return item.createdAt <= monthEnd ? sum + item.monthlyConverted : sum;
    }, 0);

    trendSeries.push({
      month: monthName,
      amount: roundMoney(monthSpend),
    });
  }

  const unsupportedList = Array.from(unsupportedCurrencies).sort();
  const isEstimated = Boolean(
    hasMixedCurrencies && (fxSnapshot?.isEstimated !== false || unsupportedList.length > 0)
  );

  return {
    overview: {
      monthlySpend,
      yearlySpend,
      activeCount,
      trialCount,
      currency: targetCurrency,
      hasMixedCurrencies,
      isEstimated,
      rateTimestamp: fxSnapshot?.rateTimestamp || DEFAULT_FX_RATE_TIMESTAMP,
      rateSource: fxSnapshot?.source || 'static',
      unsupportedCurrencies: unsupportedList,
    },
    byCurrency,
    categories,
    trendSeries,
    fx: {
      baseCurrency: 'USD',
      displayCurrency: targetCurrency,
      requestedDisplayCurrency: requestedDisplay.code,
      unsupportedDisplayCurrency,
      unsupportedCurrencies: unsupportedList,
      hasMixedCurrencies,
      isEstimated: Boolean(fxSnapshot?.isEstimated !== false || unsupportedList.length > 0),
      source: fxSnapshot?.source || 'static',
      rateTimestamp: fxSnapshot?.rateTimestamp || DEFAULT_FX_RATE_TIMESTAMP,
      rates,
    },
  };
}
