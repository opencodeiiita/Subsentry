import { BILLING_CYCLES, DEFAULT_CURRENCY } from '../constants/subscription.constants.js';

const CURRENCIES = ['USD', 'INR', 'EUR', 'GBP'];

export const validateCreateSubscription = (data) => {
  if (!data || typeof data !== 'object') return 'Invalid data';
  if (typeof data.name === 'string') data.name = data.name.trim();
  if (typeof data.billingCycle === 'string') data.billingCycle = data.billingCycle.trim().toLowerCase();
  if (typeof data.currency === 'string') data.currency = data.currency.trim().toUpperCase();
  if (!data.currency) data.currency = DEFAULT_CURRENCY;

  for (const field of ['name', 'amount', 'billingCycle', 'renewalDate']) {
    if (data[field] === undefined || data[field] === null || data[field] === '') {
      return `Missing required field: ${field}`;
    }
  }
  if (typeof data.amount !== 'number' || !Number.isFinite(data.amount) || data.amount < 0) {
    return 'Amount must be a non-negative number';
  }
  if (!Object.values(BILLING_CYCLES).includes(data.billingCycle)) return 'Invalid billing cycle';
  if (!CURRENCIES.includes(data.currency)) return 'Invalid currency';
  if (Number.isNaN(Date.parse(data.renewalDate))) return 'Invalid renewalDate';
  if (data.isTrial && !data.trialEndsAt) return 'trialEndsAt is required when isTrial is true';
  if (data.trialEndsAt && Number.isNaN(Date.parse(data.trialEndsAt))) return 'Invalid trialEndsAt';
  return null;
};
