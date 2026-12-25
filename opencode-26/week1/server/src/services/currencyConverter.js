/**
 * Currency Converter Service
 * Normalizes subscription amounts across currencies using a dated FX rate table
 * with optional cached live FX lookup and safe static fallback.
 */

export const DEFAULT_DISPLAY_CURRENCY = 'USD';
export const STATIC_FX_RATE_TIMESTAMP = '2026-12-01T00:00:00.000Z';

// Base: 1 USD -> target currency unit
export const STATIC_USD_RATES = Object.freeze({
    USD: 1,
    INR: 83,
    EUR: 0.92,
    GBP: 0.78,
    JPY: 150,
    CAD: 1.38,
    AUD: 1.53,
    SGD: 1.34,
    CHF: 0.88,
    CNY: 7.25,
    HKD: 7.8,
    NZD: 1.68,
    SEK: 10.6,
    NOK: 10.9,
    DKK: 6.86,
    AED: 3.6725,
    SAR: 3.75,
    KRW: 1390,
    BRL: 5.8,
    MXN: 20.1,
});

const DEFAULT_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

let fxCache = null;

export function clearFxCache() {
    fxCache = null;
}

export function normalizeCurrencyCode(currency, fallback = DEFAULT_DISPLAY_CURRENCY) {
    if (typeof currency !== 'string') return fallback;
    const trimmed = currency.trim().toUpperCase();
    return trimmed || fallback;
}

export function isSupportedCurrency(currency, rates = STATIC_USD_RATES) {
    const code = normalizeCurrencyCode(currency, '');
    if (!code) return false;
    const rate = rates?.[code];
    return typeof rate === 'number' && Number.isFinite(rate) && rate > 0;
}

export function roundCurrency(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
    const rounded = Math.round((value + Number.EPSILON) * 100) / 100;
    return rounded === 0 ? 0 : rounded;
}

export function toMonthlyAmount(amount, billingCycle) {
    const numeric = Number(amount);
    if (!Number.isFinite(numeric) || numeric < 0) return 0;
    if (billingCycle === 'yearly') return numeric / 12;
    if (billingCycle === 'weekly') return numeric * 4;
    return numeric;
}

function sanitizeRatesMap(rawRates) {
    if (!rawRates || typeof rawRates !== 'object') return null;
    const cleaned = { USD: 1 };
    for (const [key, value] of Object.entries(rawRates)) {
        const code = normalizeCurrencyCode(key, '');
        const num = Number(value);
        if (/^[A-Z]{3}$/.test(code) && Number.isFinite(num) && num > 0) {
            cleaned[code] = num;
        }
    }
    return Object.keys(cleaned).length > 1 ? cleaned : null;
}

/**
 * Returns dated FX rates. Uses cached live rates only when live FX is enabled
 * and succeeds; otherwise falls back cleanly to STATIC_USD_RATES.
 */
export async function getFxRateSnapshot({
    fetchLive = process.env.ENABLE_LIVE_FX === 'true',
    liveUrl = process.env.FX_API_URL || 'https://open.er-api.com/v6/latest/USD',
    fetcher = globalThis.fetch,
    ttlMs = DEFAULT_CACHE_TTL_MS,
    now = Date.now(),
} = {}) {
    if (fetchLive && fxCache && now - fxCache.fetchedAt < ttlMs) {
        return fxCache.snapshot;
    }

    if (fetchLive && typeof fetcher === 'function') {
        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 2500);
            const res = await fetcher(liveUrl, { signal: controller.signal });
            clearTimeout(timer);

            if (res?.ok) {
                const payload = await res.json();
                const liveRates = sanitizeRatesMap(payload?.rates);
                if (liveRates) {
                    const timestamp = payload?.time_last_update_utc
                        ? new Date(payload.time_last_update_utc).toISOString()
                        : new Date(now).toISOString();
                    const snapshot = {
                        rates: { ...STATIC_USD_RATES, ...liveRates },
                        rateTimestamp: timestamp,
                        rateSource: 'live-cache',
                        isFallback: false,
                    };
                    fxCache = { fetchedAt: now, snapshot };
                    return snapshot;
                }
            }
        } catch {
            // Fall through to dated static table
        }
    }

    return {
        rates: { ...STATIC_USD_RATES },
        rateTimestamp: STATIC_FX_RATE_TIMESTAMP,
        rateSource: 'static-fallback',
        isFallback: true,
    };
}

/**
 * Converts an amount from fromCurrency to toCurrency without throwing or returning NaN.
 * Unsupported currency codes return amount: null and isSupported: false so callers
 * can flag the record instead of mixing raw unconverted amounts.
 */
export function convertCurrencyAmount(
    amount,
    fromCurrency = DEFAULT_DISPLAY_CURRENCY,
    toCurrency = DEFAULT_DISPLAY_CURRENCY,
    rates = STATIC_USD_RATES
) {
    const numeric = Number(amount);
    const from = normalizeCurrencyCode(fromCurrency, DEFAULT_DISPLAY_CURRENCY);
    const to = normalizeCurrencyCode(toCurrency, DEFAULT_DISPLAY_CURRENCY);

    if (!Number.isFinite(numeric)) {
        return {
            amount: null,
            rawAmount: 0,
            fromCurrency: from,
            toCurrency: to,
            isSupported: false,
            converted: false,
            reason: 'INVALID_AMOUNT',
        };
    }

    const fromSupported = isSupportedCurrency(from, rates);
    const toSupported = isSupportedCurrency(to, rates);

    if (!fromSupported || !toSupported) {
        return {
            amount: null,
            rawAmount: numeric,
            fromCurrency: from,
            toCurrency: to,
            isSupported: false,
            converted: false,
            reason: 'UNSUPPORTED_CURRENCY',
        };
    }

    if (from === to) {
        return {
            amount: numeric,
            rawAmount: numeric,
            fromCurrency: from,
            toCurrency: to,
            isSupported: true,
            converted: false,
            reason: null,
        };
    }

    const usdAmount = numeric / rates[from];
    const convertedAmount = usdAmount * rates[to];

    return {
        amount: Number.isFinite(convertedAmount) ? convertedAmount : null,
        rawAmount: numeric,
        fromCurrency: from,
        toCurrency: to,
        isSupported: true,
        converted: true,
        reason: null,
    };
}
