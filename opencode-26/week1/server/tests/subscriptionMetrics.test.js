import { describe, expect, it } from 'vitest';
import {
  calculateMonthlySpend,
  calculateYearlySpend,
  getMonthlyAmount,
  getYearlyAmount,
} from '../src/services/subscriptionMetrics.js';

const sub = (overrides = {}) => ({ amount: 10, billingCycle: 'monthly', status: 'active', ...overrides });

const INVALID_AMOUNTS = [[NaN], [Infinity], [-Infinity], [0], [-5], ['10'], [null], [undefined]];
const INVALID_SUBSCRIPTIONS = [[null], [undefined], [{}], ['monthly'], [42]];

describe('single subscription amounts', () => {
  it.each([
    ['monthly', 120, 120, 1440],
    ['yearly', 120, 10, 120],
    ['weekly', 120, 0, 0],
    ['custom', 120, 0, 0],
    [undefined, 120, 0, 0],
  ])('converts a %s plan of %i to %i a month and %i a year', (billingCycle, amount, monthly, yearly) => {
    expect(getMonthlyAmount(sub({ billingCycle, amount }))).toBe(monthly);
    expect(getYearlyAmount(sub({ billingCycle, amount }))).toBe(yearly);
  });

  it.each(['paused', 'cancelled', undefined])('counts nothing for status %s', (status) => {
    expect(getMonthlyAmount(sub({ status }))).toBe(0);
    expect(getYearlyAmount(sub({ status }))).toBe(0);
  });

  it.each(INVALID_AMOUNTS)('counts nothing for amount %s', (amount) => {
    expect(getMonthlyAmount(sub({ amount }))).toBe(0);
    expect(getYearlyAmount(sub({ amount }))).toBe(0);
  });

  it.each(INVALID_SUBSCRIPTIONS)('counts nothing for subscription %j', (subscription) => {
    expect(getMonthlyAmount(subscription)).toBe(0);
    expect(getYearlyAmount(subscription)).toBe(0);
  });
});

describe('spend totals', () => {
  it('adds monthly and yearly plans and skips inactive ones', () => {
    const subscriptions = [
      sub({ amount: 15.99 }),
      sub({ amount: 120, billingCycle: 'yearly' }),
      sub({ amount: 500, status: 'paused' }),
      sub({ amount: 500, status: 'cancelled' }),
    ];
    expect(calculateMonthlySpend(subscriptions)).toBe(25.99);
    expect(calculateYearlySpend(subscriptions)).toBe(311.88);
  });

  it('rounds the total, not each subscription, to 2 decimal places', () => {
    const yearlyPlans = Array.from({ length: 3 }, () => sub({ amount: 100, billingCycle: 'yearly' }));
    expect(calculateMonthlySpend(yearlyPlans.slice(0, 1))).toBe(8.33);
    expect(calculateMonthlySpend(yearlyPlans)).toBe(25);
    expect(calculateYearlySpend([sub({ amount: 0.1, billingCycle: 'yearly' }), sub({ amount: 0.2, billingCycle: 'yearly' })])).toBe(0.3);
  });

  it.each([[undefined], [null], [{}], ['subscriptions'], [42], [[]]])('returns 0 for %j', (subscriptions) => {
    expect(calculateMonthlySpend(subscriptions)).toBe(0);
    expect(calculateYearlySpend(subscriptions)).toBe(0);
  });

  it('still totals the valid subscriptions when others are malformed', () => {
    const subscriptions = [
      sub(),
      ...INVALID_SUBSCRIPTIONS.map(([subscription]) => subscription),
      ...INVALID_AMOUNTS.map(([amount]) => sub({ amount })),
    ];
    expect(calculateMonthlySpend(subscriptions)).toBe(10);
    expect(calculateYearlySpend(subscriptions)).toBe(120);
  });

  it('rejects arrays passed as a single subscription and handles sparse arrays', () => {
    expect(getMonthlyAmount([])).toBe(0);
    expect(getYearlyAmount([])).toBe(0);
    expect(getMonthlyAmount([sub({ amount: 50 })])).toBe(0);
    expect(getYearlyAmount([sub({ amount: 50 })])).toBe(0);

    // eslint-disable-next-line no-sparse-arrays
    const sparse = [sub({ amount: 12 }), , sub({ amount: 8 })];
    expect(calculateMonthlySpend(sparse)).toBe(20);
    expect(calculateYearlySpend(sparse)).toBe(240);
  });

  it.each([
    [1.005, 1.01],
    [10.075, 10.08],
    [4.335, 4.34],
    [0.004, 0],
    [0.005, 0.01],
  ])('rounds half-up midpoint monthly spend %s to %s', (amount, expected) => {
    expect(calculateMonthlySpend([sub({ amount })])).toBe(expected);
  });

  it('guards against yearly multiplication overflow without returning Infinity', () => {
    expect(getYearlyAmount(sub({ amount: Number.MAX_VALUE, billingCycle: 'monthly' }))).toBe(0);
    expect(calculateYearlySpend([sub({ amount: Number.MAX_VALUE, billingCycle: 'monthly' })])).toBe(0);
  });
});
