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
});
