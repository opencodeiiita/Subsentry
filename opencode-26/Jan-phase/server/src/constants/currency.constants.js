export const SUPPORTED_CURRENCIES = [
  'USD', 'EUR', 'GBP', 'INR', 'JPY', 'AUD', 'CAD', 'CHF', 'CNY', 'SEK',
  'NZD', 'MXN', 'SGD', 'HKD', 'NOK', 'KRW', 'TRY', 'RUB', 'BRL', 'ZAR',
];

export const DEFAULT_DISPLAY_CURRENCY = 'USD';

export const isSupportedCurrency = (value) =>
  typeof value === 'string' && SUPPORTED_CURRENCIES.includes(value.trim().toUpperCase());

export const normalizeCurrency = (value) =>
  isSupportedCurrency(value) ? value.trim().toUpperCase() : null;
