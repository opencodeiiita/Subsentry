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

  it.each([
    [119.94, 10],
    [14.94, 1.25],
    [1.14, 0.1],
    [119.88, 9.99],
  ])('shows a yearly plan of %s as %s a month', (amount, monthly) => {
    expect(calculateMonthlySpend([sub({ amount, billingCycle: 'yearly' })])).toBe(monthly);
  });

  it('rounds the monthly share of every yearly price up to 100 correctly', () => {
    const wrong = [];
    for (let cents = 1; cents <= 10000; cents += 1) {
      const expected = Math.floor((cents + 6) / 12) / 100;
      const actual = calculateMonthlySpend([sub({ amount: cents / 100, billingCycle: 'yearly' })]);
      if (actual !== expected) wrong.push(cents / 100);
    }
    expect(wrong).toEqual([]);
  });

  it('keeps totals stable when many small amounts are added', () => {
    const plans = Array.from({ length: 100 }, () => sub({ amount: 0.1 }));
    expect(calculateMonthlySpend(plans)).toBe(10);
    expect(calculateYearlySpend(plans)).toBe(120);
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

  it('rejects array inputs passed as a single subscription', () => {
    expect(getMonthlyAmount([])).toBe(0);
    expect(getYearlyAmount([])).toBe(0);
    expect(getMonthlyAmount([sub({ amount: 50 })])).toBe(0);
    expect(getYearlyAmount([sub({ amount: 50 })])).toBe(0);
  });

  it('handles sparse arrays cleanly without throwing', () => {
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [sub({ amount: 12 }), , sub({ amount: 8 })];
    expect(calculateMonthlySpend(sparse)).toBe(20);
    expect(calculateYearlySpend(sparse)).toBe(240);
  });

  it('handles floating-point rounding stability and overflow safely', () => {
    expect(calculateMonthlySpend([sub({ amount: 1.005 })])).toBe(1.01);
    expect(calculateYearlySpend([sub({ amount: Number.MAX_VALUE, billingCycle: 'monthly' })])).toBe(0);
  });
});

describe('currency rounding regression cases', () => {
  it.each([
    [1.005, 1.01],
    [10.075, 10.08],
    [4.335, 4.34],
    [19.999, 20],
    [0.004, 0],
    [0.005, 0.01],
  ])('rounds monthly spend of %s to %s', (amount, expected) => {
    expect(calculateMonthlySpend([sub({ amount })])).toBe(expected);
  });

  it.each([
    [1.005, 1.01],
    [10.075, 10.08],
    [19.999, 20],
  ])('rounds yearly spend of %s to %s', (amount, expected) => {
    expect(calculateYearlySpend([
      sub({ amount, billingCycle: 'yearly' }),
    ])).toBe(expected);
  });

  it('preserves fractional amounts until the final total', () => {
    const plans = [
      sub({ amount: 0.004 }),
      sub({ amount: 0.004 }),
      sub({ amount: 0.004 }),
    ];

    expect(calculateMonthlySpend(plans)).toBe(0.01);
  });
});

describe('arithmetic overflow protection', () => {
  it('rejects a monthly amount that overflows during yearly conversion', () => {
    expect(getYearlyAmount(
      sub({ amount: Number.MAX_VALUE })
    )).toBe(0);
  });

  it('preserves valid yearly contributions alongside overflowing conversions', () => {
    const plans = [
      sub({ amount: Number.MAX_VALUE }),
      sub({ amount: 10 }),
    ];

    expect(calculateYearlySpend(plans)).toBe(120);
  });

  it('prevents overflow while rounding large finite monthly totals', () => {
    const total = calculateMonthlySpend([
      sub({ amount: Number.MAX_VALUE }),
    ]);

    expect(Number.isFinite(total)).toBe(true);
    expect(total).toBe(Number.MAX_VALUE);
  });

  it('handles overflow during monthly aggregation', () => {
    const plans = [
      sub({ amount: Number.MAX_VALUE }),
      sub({ amount: Number.MAX_VALUE }),
    ];

    expect(calculateMonthlySpend(plans)).toBe(0);
  });

  it('handles overflow during yearly aggregation', () => {
    const plans = [
      sub({ amount: Number.MAX_VALUE, billingCycle: 'yearly' }),
      sub({ amount: Number.MAX_VALUE, billingCycle: 'yearly' }),
    ];

    expect(calculateYearlySpend(plans)).toBe(0);
  });
});
