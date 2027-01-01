/** Currencies the dashboard can display. Kept in step with the client's CURRENCY_OPTIONS. */
export const SUPPORTED_CURRENCIES = Object.freeze([
  'USD',
  'INR',
  'EUR',
  'GBP',
  'CAD',
  'AUD',
  'JPY',
  'SGD',
]);

export const DEFAULT_DISPLAY_CURRENCY = 'USD';

/** Normalise a requested currency, or return null when it is not supported. */
export function normaliseCurrency(value) {
  if (typeof value !== 'string') return null;
  const currency = value.trim().toUpperCase();
  return SUPPORTED_CURRENCIES.includes(currency) ? currency : null;
}
