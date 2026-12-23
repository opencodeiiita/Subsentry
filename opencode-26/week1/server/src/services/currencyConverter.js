import { DEFAULT_CURRENCY } from '../constants/subscription.constants.js';

export const DEFAULT_BASE_CURRENCY = DEFAULT_CURRENCY;
export const DEFAULT_RATE_TIMESTAMP = '2026-12-20T00:00:00.000Z';
export const DEFAULT_FX_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

/**
 * Static fallback FX rate table anchored to USD (1 USD = rate units of currency).
 * Can be overridden via FX_RATES_JSON and FX_RATE_TIMESTAMP env vars, or backed
 * by an optional cached live provider via FX_API_URL.
 */
export const DEFAULT_FX_RATES = Object.freeze({
  USD: 1,
  INR: 83,
  EUR: 0.92,
  GBP: 0.78,
  CAD: 1.36,
  AUD: 1.53,
  JPY: 150,
});

let cachedLiveSnapshot = null;

export function clearFxCache() {
  cachedLiveSnapshot = null;
}

/**
 * Normalize a currency code string.
 * Empty/null/undefined defaults to USD; non-empty values are trimmed and uppercased
 * without silently coercing unknown codes to USD.
 */
export function normalizeCurrencyCode(code) {
  if (code === undefined || code === null) return DEFAULT_BASE_CURRENCY;
  const normalized = String(code).trim().toUpperCase();
  return normalized || DEFAULT_BASE_CURRENCY;
}

export function isSupportedCurrency(code, rates = getStaticFxRates()) {
  if (!code || typeof code !== 'string') return false;
  const normalized = code.trim().toUpperCase();
  if (!Object.prototype.hasOwnProperty.call(rates, normalized)) return false;
  const rate = rates[normalized];
  return Number.isFinite(rate) && rate > 0;
}

export function getStaticFxRates() {
  const raw = process.env.FX_RATES_JSON;
  if (!raw) {
    return { ...DEFAULT_FX_RATES };
  }

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_FX_RATES };
    }

    const merged = { ...DEFAULT_FX_RATES };
    for (const [key, value] of Object.entries(parsed)) {
      const code = String(key).trim().toUpperCase();
      const numeric = Number(value);
      if (code && Number.isFinite(numeric) && numeric > 0) {
        merged[code] = numeric;
      }
    }
    // Always keep base anchor valid
    merged[DEFAULT_BASE_CURRENCY] = 1;
    return merged;
  } catch {
    return { ...DEFAULT_FX_RATES };
  }
}

export function getStaticRateTimestamp() {
  const configured = process.env.FX_RATE_TIMESTAMP;
  if (configured) {
    const parsed = new Date(configured);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
  }
  return DEFAULT_RATE_TIMESTAMP;
}

/**
 * Returns the active FX rate table and metadata.
 * If FX_API_URL is configured, attempts a cached live fetch and gracefully falls
 * back to the dated static FX table on network error, timeout, or invalid payload.
 */
export async function getFxRateSnapshot({ fetchImpl = globalThis.fetch, now = Date.now() } = {}) {
  const apiUrl = process.env.FX_API_URL;
  const ttlMs = Number(process.env.FX_CACHE_TTL_MS) > 0
    ? Number(process.env.FX_CACHE_TTL_MS)
    : DEFAULT_FX_CACHE_TTL_MS;

  if (apiUrl && cachedLiveSnapshot && cachedLiveSnapshot.url === apiUrl && now < cachedLiveSnapshot.expiresAt) {
    return {
      baseCurrency: DEFAULT_BASE_CURRENCY,
      rates: { ...cachedLiveSnapshot.rates },
      rateTimestamp: cachedLiveSnapshot.rateTimestamp,
      rateSource: 'live',
      isLive: true,
    };
  }

  if (apiUrl && typeof fetchImpl === 'function') {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 2500);
    try {
      const response = await fetchImpl(apiUrl, { signal: controller.signal });
      if (response && response.ok) {
        const payload = await response.json();
        const incomingRates = payload?.rates || payload?.conversion_rates;
        if (incomingRates && typeof incomingRates === 'object' && !Array.isArray(incomingRates)) {
          const sanitized = { ...getStaticFxRates() };
          let validCount = 0;
          for (const [key, value] of Object.entries(incomingRates)) {
            const code = String(key).trim().toUpperCase();
            const numeric = Number(value);
            if (code && Number.isFinite(numeric) && numeric > 0) {
              sanitized[code] = numeric;
              validCount += 1;
            }
          }
          if (validCount > 0) {
            sanitized[DEFAULT_BASE_CURRENCY] = 1;
            const rawTimestamp = payload?.timestamp || payload?.time_last_update_utc || payload?.date;
            const parsedTs = rawTimestamp ? new Date(rawTimestamp) : new Date(now);
            const rateTimestamp = !Number.isNaN(parsedTs.getTime())
              ? parsedTs.toISOString()
              : new Date(now).toISOString();

            cachedLiveSnapshot = {
              url: apiUrl,
              rates: sanitized,
              rateTimestamp,
              expiresAt: now + ttlMs,
            };

            return {
              baseCurrency: DEFAULT_BASE_CURRENCY,
              rates: { ...sanitized },
              rateTimestamp,
              rateSource: 'live',
              isLive: true,
            };
          }
        }
      }
    } catch {
      // Fall back cleanly to dated static FX table
    } finally {
      clearTimeout(timeoutId);
    }
  }

  return {
    baseCurrency: DEFAULT_BASE_CURRENCY,
    rates: getStaticFxRates(),
    rateTimestamp: getStaticRateTimestamp(),
    rateSource: 'static',
    isLive: false,
  };
}

/**
 * Resolves the requested displayCurrency query param against supported rates.
 * Unsupported codes fall back gracefully to USD and are flagged.
 */
export function resolveDisplayCurrency(requested, rates = getStaticFxRates()) {
  const raw = Array.isArray(requested) ? requested[0] : requested;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return {
      displayCurrency: DEFAULT_BASE_CURRENCY,
      requestedCurrency: null,
      isFallback: false,
    };
  }

  const normalized = String(raw).trim().toUpperCase();
  if (isSupportedCurrency(normalized, rates)) {
    return {
      displayCurrency: normalized,
      requestedCurrency: normalized,
      isFallback: false,
    };
  }

  return {
    displayCurrency: DEFAULT_BASE_CURRENCY,
    requestedCurrency: normalized,
    isFallback: true,
  };
}

/**
 * Normalizes a subscription's raw billing amount into a monthly equivalent.
 */
export function toMonthlyAmount(amount, billingCycle) {
  const numeric = Number(amount);
  if (!Number.isFinite(numeric)) return 0;

  if (billingCycle === 'yearly') return numeric / 12;
  if (billingCycle === 'weekly') return numeric * 4;
  return numeric;
}

export function roundCurrency(value) {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round((value + Number.EPSILON) * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Converts an amount from one currency to another using the provided USD-anchored FX rates.
 * Never returns NaN or Infinity; unknown/unsupported currency codes are flagged cleanly.
 */
export function convertAmount(amount, fromCurrency, toCurrency, rates = getStaticFxRates()) {
  const originalCurrency = normalizeCurrencyCode(fromCurrency);
  const targetCurrency = normalizeCurrencyCode(toCurrency);
  const numericAmount = Number(amount);

  if (!Number.isFinite(numericAmount)) {
    return {
      amount: 0,
      originalAmount: 0,
      converted: false,
      isEstimated: false,
      isUnsupported: true,
      originalCurrency,
      targetCurrency,
      rate: null,
    };
  }

  const fromSupported = isSupportedCurrency(originalCurrency, rates);
  const toSupported = isSupportedCurrency(targetCurrency, rates);

  if (!fromSupported || !toSupported) {
    return {
      amount: 0,
      originalAmount: numericAmount,
      converted: false,
      isEstimated: true,
      isUnsupported: true,
      originalCurrency,
      targetCurrency,
      rate: null,
    };
  }

  if (originalCurrency === targetCurrency) {
    return {
      amount: numericAmount,
      originalAmount: numericAmount,
      converted: false,
      isEstimated: false,
      isUnsupported: false,
      originalCurrency,
      targetCurrency,
      rate: 1,
    };
  }

  const fromRate = rates[originalCurrency];
  const toRate = rates[targetCurrency];
  const rate = toRate / fromRate;
  const convertedAmount = (numericAmount / fromRate) * toRate;

  return {
    amount: convertedAmount,
    originalAmount: numericAmount,
    converted: true,
    isEstimated: true,
    isUnsupported: false,
    originalCurrency,
    targetCurrency,
    rate,
  };
}
