import { BILLING_CYCLES, SUBSCRIPTION_STATUS } from '../constants/subscription.constants.js';

const isValidSubscription = (subscription) =>
  Boolean(subscription && typeof subscription === 'object' && !Array.isArray(subscription));

// Round to 2 decimal places. 119.94 / 12 is stored as 9.99499..., so the float
// error is removed first, otherwise half cents round down.
const roundSpend = (total) => {
  if (!Number.isFinite(total) || total <= 0) return 0;
  if (!Number.isFinite(total * 100)) return total;
  const rounded = Math.round(Number((total * 100).toFixed(6))) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
};

// Convert a subscription into its yearly amount
export const getYearlyAmount = (subscription) => {
  if (!isValidSubscription(subscription)) return 0;

  const { amount, billingCycle, status } = subscription;

  if (status !== SUBSCRIPTION_STATUS.ACTIVE) return 0;
  if (!Number.isFinite(amount) || amount <= 0) return 0;

  switch (billingCycle) {
    case BILLING_CYCLES.MONTHLY:
      return Number.isFinite(amount * 12) ? amount * 12 : 0;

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

  return roundSpend(total);
};

// Convert a subscription into its monthly amount
export const getMonthlyAmount = (subscription) => {
  if (!isValidSubscription(subscription)) return 0;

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
  return roundSpend(total);
};
