import { BILLING_CYCLES, SUBSCRIPTION_STATUS } from '../constants/subscription.constants.js';

const isPlainRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const normalizeEnum = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '');

const roundToCents = (value) => {
  if (!Number.isFinite(value)) return 0;
  if (!Number.isFinite(value * 100)) return value;
  const rounded = Math.round((value + Number.EPSILON) * 100) / 100;
  return rounded === 0 ? 0 : rounded;
};

const isActiveWithValidAmount = (subscription) => {
  if (!isPlainRecord(subscription)) return false;
  const { amount, status } = subscription;
  if (normalizeEnum(status) !== SUBSCRIPTION_STATUS.ACTIVE) return false;
  return typeof amount === 'number' && Number.isFinite(amount) && amount > 0;
};

// Convert a subscription into its yearly amount
export const getYearlyAmount = (subscription) => {
  if (!isActiveWithValidAmount(subscription)) return 0;

  const { amount } = subscription;
  const billingCycle = normalizeEnum(subscription.billingCycle);

  switch (billingCycle) {
    case BILLING_CYCLES.MONTHLY: {
      const yearly = amount * 12;
      return Number.isFinite(yearly) ? yearly : 0;
    }

    case BILLING_CYCLES.YEARLY:
      return amount;

    default:
      return 0;
  }
};

// Calculate total yearly spend
export const calculateYearlySpend = (subscriptions) => {
  if (!Array.isArray(subscriptions)) return 0;

  const total = subscriptions.reduce((sum, sub) => {
    const next = sum + getYearlyAmount(sub);
    return Number.isFinite(next) ? next : sum;
  }, 0);

  return roundToCents(total);
};

// Convert a subscription into its monthly amount
export const getMonthlyAmount = (subscription) => {
  if (!isActiveWithValidAmount(subscription)) return 0;

  const { amount } = subscription;
  const billingCycle = normalizeEnum(subscription.billingCycle);

  switch (billingCycle) {
    case BILLING_CYCLES.MONTHLY:
      return amount;

    case BILLING_CYCLES.YEARLY:
      return amount / 12;

    default:
      // Ignore weekly, custom, or unsupported cycles
      return 0;
  }
};

// Calculate total effective monthly spend
export const calculateMonthlySpend = (subscriptions) => {
  if (!Array.isArray(subscriptions)) return 0;

  const total = subscriptions.reduce((sum, sub) => {
    const next = sum + getMonthlyAmount(sub);
    return Number.isFinite(next) ? next : sum;
  }, 0);

  // Round to 2 decimal places
  return roundToCents(total);
};
