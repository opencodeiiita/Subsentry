import { BILLING_CYCLES, SUBSCRIPTION_STATUS } from '../constants/subscription.constants.js';

const roundToCents = (value) => {
  if (!Number.isFinite(value) || value === 0) return 0;
  return Math.round((value + Number.EPSILON) * 100) / 100;
};

// Convert a subscription into its yearly amount
export const getYearlyAmount = (subscription) => {
  if (!subscription || typeof subscription !== 'object') return 0;

  const { amount, billingCycle, status } = subscription;

  if (status !== SUBSCRIPTION_STATUS.ACTIVE) return 0;
  if (!Number.isFinite(amount) || amount <= 0) return 0;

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
    return sum + getYearlyAmount(sub);
  }, 0);

  return roundToCents(total);
};

// Convert a subscription into its monthly amount
export const getMonthlyAmount = (subscription) => {
  if (!subscription || typeof subscription !== 'object') return 0;

  const { amount, billingCycle, status } = subscription;

  // Ignore inactive or invalid subscriptions
  if (status !== SUBSCRIPTION_STATUS.ACTIVE) return 0;
  if (!Number.isFinite(amount) || amount <= 0) return 0;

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
    return sum + getMonthlyAmount(sub);
  }, 0);

  // Round to 2 decimal places
  return roundToCents(total);
};
