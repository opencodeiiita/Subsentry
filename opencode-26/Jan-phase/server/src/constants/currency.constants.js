export const SUPPORTED_CURRENCIES = ['USD', 'INR', 'EUR', 'GBP', 'JPY', 'CAD', 'AUD', 'SGD', 'CHF', 'CNY', 'HKD', 'NZD', 'SEK', 'NOK', 'DKK', 'AED', 'SAR', 'KRW', 'BRL', 'MXN'];
// Keep in sync with CURRENCY_OPTIONS in client/src/lib/utils.ts.

export const DEFAULT_DISPLAY_CURRENCY = 'USD';

export const isSupportedCurrency = (value) =>
  typeof value === 'string' && SUPPORTED_CURRENCIES.includes(value.trim().toUpperCase());

export const normalizeCurrency = (value) =>
  isSupportedCurrency(value) ? value.trim().toUpperCase() : null;
