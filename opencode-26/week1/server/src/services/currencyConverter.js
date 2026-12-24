import { BILLING_CYCLES, DEFAULT_CURRENCY } from '../constants/subscription.constants.js';

// Units of each currency per 1 USD, from the ECB reference rates (via frankfurter.dev).
const DEFAULT_RATES = Object.freeze({ USD: 1, INR: 92.85, EUR: 0.9365, GBP: 0.78357 });
const DEFAULT_RATES_DATE = '2026-12-23';

const WEEKS_PER_MONTH = 52 / 12;

const round = (value) => Math.round((value + Number.EPSILON) * 100) / 100;

const normalizeCode = (currency) =>
  typeof currency === 'string' && currency.trim()
    ? currency.trim().toUpperCase()
    : DEFAULT_CURRENCY;

/**
 * FX_RATES (JSON, units per 1 USD) and FX_RATES_DATE must be set together, so
 * custom rates can never be shown with the built-in table's date.
 */
export function loadRates(env = process.env) {
  const fallback = {
    rates: DEFAULT_RATES,
    rateTimestamp: new Date(DEFAULT_RATES_DATE).toISOString(),
  };
  if (!env.FX_RATES && !env.FX_RATES_DATE) return fallback;

  try {
    const entries = Object.entries(JSON.parse(env.FX_RATES));
    const date = new Date(env.FX_RATES_DATE);
    const valid =
      entries.length > 0 &&
      entries.every(([, rate]) => Number.isFinite(rate) && rate > 0) &&
      !Number.isNaN(date.getTime());
    if (!valid) throw new Error('expected positive rates and a valid date');

    const rates = Object.fromEntries(entries.map(([code, rate]) => [normalizeCode(code), rate]));
    return { rates: { ...rates, USD: 1 }, rateTimestamp: date.toISOString() };
  } catch (error) {
    console.warn(`Ignoring FX_RATES / FX_RATES_DATE: ${error.message}`);
    return fallback;
  }
}

/** Returns null when either currency has no rate, so callers never add up a wrong number. */
export function convert(amount, from, to, rates) {
  if (!Number.isFinite(amount)) return null;
  const source = normalizeCode(from);
  const target = normalizeCode(to);
  if (source === target) return amount;
  if (!Object.hasOwn(rates, source) || !Object.hasOwn(rates, target)) return null;
  return (amount / rates[source]) * rates[target];
}

export function toMonthlyAmount({ amount, billingCycle }) {
  if (!Number.isFinite(amount)) return 0;
  if (billingCycle === BILLING_CYCLES.YEARLY) return amount / 12;
  if (billingCycle === BILLING_CYCLES.WEEKLY) return amount * WEEKS_PER_MONTH;
  return amount;
}

/**
 * Totals a user's subscriptions in one currency, and separately per original currency.
 * Subscriptions without a rate stay in `byCurrency` and are listed in `unconverted`.
 */
export function summarizeSpend(subscriptions, displayCurrency, { rates, rateTimestamp }) {
  const target = normalizeCode(displayCurrency);
  const totals = new Map();
  const converted = [];
  const unconverted = [];
  let isEstimated = false;

  for (const subscription of subscriptions) {
    const currency = normalizeCode(subscription.currency);
    const nativeMonthly = toMonthlyAmount(subscription);

    const entry = totals.get(currency) ?? { monthly: 0, count: 0 };
    entry.monthly += nativeMonthly;
    entry.count += 1;
    totals.set(currency, entry);

    const monthly = convert(nativeMonthly, currency, target, rates);
    if (monthly === null) {
      unconverted.push({
        id: String(subscription._id),
        name: subscription.name,
        amount: subscription.amount,
        currency,
        billingCycle: subscription.billingCycle,
      });
      continue;
    }
    if (currency !== target) isEstimated = true;
    converted.push({ subscription, monthly });
  }

  const monthlyTotal = converted.reduce((sum, { monthly }) => sum + monthly, 0);

  return {
    displayCurrency: target,
    isEstimated,
    rateTimestamp,
    monthlySpend: round(monthlyTotal),
    yearlySpend: round(monthlyTotal * 12),
    byCurrency: [...totals]
      .map(([currency, { monthly, count }]) => ({
        currency,
        monthlyTotal: round(monthly),
        yearlyTotal: round(monthly * 12),
        count,
      }))
      .sort((a, b) => a.currency.localeCompare(b.currency)),
    converted,
    unconverted,
  };
}

export { round };
