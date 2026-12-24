/**
 * Currency conversion service.
 *
 * Uses a dated static FX rate table (rates are units of currency per 1 USD).
 * The table can be overridden with the FX_RATES_JSON environment variable
 * (for example: {"USD":1,"INR":83,"EUR":0.92}) and the rate date can be set
 * with FX_RATES_TIMESTAMP. Because these rates are offline/static, conversion
 * metadata is flagged as estimated.
 */

export const BASE_CURRENCY = 'USD';
export const DEFAULT_RATE_TIMESTAMP = '2026-12-01T00:00:00.000Z';

export const STATIC_FX_RATES = Object.freeze({
  USD: 1,
  INR: 83,
  EUR: 0.92,
  GBP: 0.78,
  CAD: 1.36,
  AUD: 1.52,
  JPY: 149.5,
  CHF: 0.88,
  CNY: 7.23,
  SGD: 1.34,
  AED: 3.67,
  NZD: 1.64,
  SEK: 10.5,
  NOK: 10.7,
  DKK: 6.87,
  ZAR: 18.3,
  BRL: 5,
  MXN: 17,
  KRW: 1340,
  HKD: 7.8,
});

function parseConfiguredRates(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }

    const rates = {};
    for (const [key, value] of Object.entries(parsed)) {
      const code = typeof key === 'string' ? key.trim().toUpperCase() : '';
      const rate = Number(value);
      if (/^[A-Z]{3}$/.test(code) && Number.isFinite(rate) && rate > 0) {
        rates[code] = rate;
      }
    }

    if (Object.keys(rates).length === 0) return null;
    return rates;
  } catch {
    return null;
  }
}

/**
 * Returns the active FX rate table and its metadata.
 * Static/configured rates are always marked as estimated.
 */
export function getRateTable() {
  const configuredRates = parseConfiguredRates(process.env.FX_RATES_JSON);
  const rates = {
    ...STATIC_FX_RATES,
    ...(configuredRates ?? {}),
    [BASE_CURRENCY]: 1,
  };
  const configuredTimestamp =
    typeof process.env.FX_RATES_TIMESTAMP === 'string' &&
    process.env.FX_RATES_TIMESTAMP.trim()
      ? process.env.FX_RATES_TIMESTAMP.trim()
      : null;

  return {
    baseCurrency: BASE_CURRENCY,
    rates: Object.freeze(rates),
    rateTimestamp: configuredTimestamp || DEFAULT_RATE_TIMESTAMP,
    isEstimated: true,
    source: configuredRates ? 'configured-static' : 'static-fallback',
  };
}

export function getSupportedCurrencies() {
  return Object.keys(getRateTable().rates).sort();
}

/**
 * Normalizes a currency code. Missing/blank values fall back to `fallback`.
 * Unknown codes are preserved (uppercased) so callers can flag them instead of
 * accidentally treating them as the fallback currency.
 */
export function normalizeCurrencyCode(currency, fallback = null) {
  if (typeof currency !== 'string') return fallback;
  const code = currency.trim().toUpperCase();
  return code || fallback;
}

export function isSupportedCurrency(currency, rates = getRateTable().rates) {
  const code = normalizeCurrencyCode(currency);
  return Boolean(code) && Object.prototype.hasOwnProperty.call(rates, code);
}

export function getRateTableMetadata() {
  const table = getRateTable();
  return {
    baseCurrency: table.baseCurrency,
    rateTimestamp: table.rateTimestamp,
    isEstimated: table.isEstimated,
    source: table.source,
    supportedCurrencies: Object.keys(table.rates).sort(),
  };
}

/**
 * Resolves the requested display currency, falling back to `defaultCurrency`
 * (USD) when the requested code is missing or unsupported.
 */
export function resolveDisplayCurrency(
  requestedCurrency,
  defaultCurrency = BASE_CURRENCY
) {
  const table = getRateTable();
  const requested = normalizeCurrencyCode(requestedCurrency);
  const fallbackCandidate = normalizeCurrencyCode(defaultCurrency, BASE_CURRENCY);
  const fallback = isSupportedCurrency(fallbackCandidate, table.rates)
    ? fallbackCandidate
    : BASE_CURRENCY;

  if (requested && isSupportedCurrency(requested, table.rates)) {
    return {
      displayCurrency: requested,
      requestedCurrency: requested,
      fallbackUsed: false,
      unsupportedCurrency: null,
      rateTimestamp: table.rateTimestamp,
      isEstimated: table.isEstimated,
      source: table.source,
    };
  }

  return {
    displayCurrency: fallback,
    requestedCurrency: requested,
    fallbackUsed: Boolean(requested),
    unsupportedCurrency: requested || null,
    rateTimestamp: table.rateTimestamp,
    isEstimated: table.isEstimated,
    source: table.source,
  };
}

/**
 * Returns the exchange rate and metadata for a currency pair.
 * Unsupported codes produce a supported:false result with rate:null (never NaN).
 */
export function getExchangeRate(fromCurrency, toCurrency) {
  const table = getRateTable();
  const from =
    normalizeCurrencyCode(fromCurrency, BASE_CURRENCY) || BASE_CURRENCY;
  const to = normalizeCurrencyCode(toCurrency, BASE_CURRENCY) || BASE_CURRENCY;
  const unsupportedCurrencies = [];

  if (!isSupportedCurrency(from, table.rates)) unsupportedCurrencies.push(from);
  if (!isSupportedCurrency(to, table.rates) && !unsupportedCurrencies.includes(to)) {
    unsupportedCurrencies.push(to);
  }

  if (unsupportedCurrencies.length > 0) {
    return {
      fromCurrency: from,
      toCurrency: to,
      rate: null,
      rateTimestamp: table.rateTimestamp,
      isEstimated: table.isEstimated,
      source: table.source,
      supported: false,
      unsupportedCurrencies,
    };
  }

  const rate =
    from === to ? 1 : (1 / table.rates[from]) * table.rates[to];

  return {
    fromCurrency: from,
    toCurrency: to,
    rate,
    rateTimestamp: table.rateTimestamp,
    isEstimated: table.isEstimated,
    source: table.source,
    supported: true,
    unsupportedCurrencies: [],
  };
}

/**
 * Converts an amount between currencies.
 *
 * Always returns a finite numeric `amount` (0 for invalid amounts or
 * unsupported currencies) and includes conversion metadata. Callers can use
 * `supported` / `unsupported` to flag results containing unknown codes.
 */
export function convertAmount(amount, fromCurrency, toCurrency) {
  const numericAmount = typeof amount === 'number' ? amount : Number(amount);
  const safeAmount = Number.isFinite(numericAmount) ? numericAmount : 0;
  const quote = getExchangeRate(fromCurrency, toCurrency);

  if (!quote.supported) {
    return {
      amount: 0,
      originalAmount: safeAmount,
      currency: quote.toCurrency,
      fromCurrency: quote.fromCurrency,
      toCurrency: quote.toCurrency,
      rate: null,
      rateTimestamp: quote.rateTimestamp,
      isEstimated: quote.isEstimated,
      source: quote.source,
      supported: false,
      unsupported: true,
      unsupportedCurrency: quote.unsupportedCurrencies[0] ?? null,
      unsupportedCurrencies: quote.unsupportedCurrencies,
    };
  }

  const converted = safeAmount * quote.rate;
  return {
    amount: Number.isFinite(converted) ? converted : 0,
    originalAmount: safeAmount,
    currency: quote.toCurrency,
    fromCurrency: quote.fromCurrency,
    toCurrency: quote.toCurrency,
    rate: quote.rate,
    rateTimestamp: quote.rateTimestamp,
    isEstimated: quote.isEstimated,
    source: quote.source,
    supported: true,
    unsupported: false,
    unsupportedCurrency: null,
    unsupportedCurrencies: [],
  };
}
