import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  convertCurrency,
  convertCurrencyWithMeta,
  formatCurrency,
  getDaysUntilRenewal,
  isSupportedCurrency,
  isUrgentRenewal,
} from './utils';

const rates = { USD: 1, INR: 80, EUR: 0.5 };

describe('formatCurrency', () => {
  it.each([
    [1234.5, 'USD', '$1,234.50'],
    [1234.5, ' inr ', '₹1,234.50'],
    [-5, 'USD', '-$5.00'],
    [10, '', '$10.00'],
  ])('formats %s with currency "%s"', (amount, currency, expected) => {
    expect(formatCurrency(amount, currency)).toBe(expected);
  });

  it.each([NaN, Infinity, -Infinity])('treats %s as zero', (amount) => {
    expect(formatCurrency(amount)).toBe('$0.00');
  });

  it('falls back to plain text for a malformed currency code', () => {
    expect(formatCurrency(12, 'bitcoin')).toBe('12.00 BITCOIN');
  });
});

describe('currency conversion', () => {
  it('converts between two non-USD currencies through USD', () => {
    expect(convertCurrency(80, 'INR', 'EUR', rates)).toBe(0.5);
  });

  it('normalizes currency codes before converting', () => {
    expect(convertCurrency(2, ' usd ', 'inr', rates)).toBe(160);
  });

  it('does not convert when both currencies match', () => {
    expect(convertCurrencyWithMeta(25, 'EUR', 'eur', rates)).toEqual({
      amount: 25,
      isSupported: true,
      converted: false,
    });
  });

  it.each([
    ['XYZ', 'USD'],
    ['USD', 'XYZ'],
  ])('keeps the amount when converting %s to %s', (from, to) => {
    expect(convertCurrencyWithMeta(25, from, to, rates)).toEqual({
      amount: 25,
      isSupported: false,
      converted: false,
    });
  });

  it.each([0, -1, NaN])('rejects an exchange rate of %s', (rate) => {
    const badRates = { USD: 1, BAD: rate };
    expect(isSupportedCurrency('BAD', badRates)).toBe(false);
    expect(convertCurrencyWithMeta(25, 'USD', 'BAD', badRates).converted).toBe(false);
  });

  it('treats a non-finite amount as zero', () => {
    expect(convertCurrency(NaN, 'USD', 'INR', rates)).toBe(0);
  });
});

describe('renewal days and urgency', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Late evening on the last day of the year, to cross a year boundary
    vi.setSystemTime(new Date(2026, 11, 31, 23, 30));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    [new Date(2026, 11, 30, 23, 59), -1, false],
    [new Date(2026, 11, 31, 0, 0), 0, true],
    [new Date(2027, 0, 1, 0, 1), 1, true],
    [new Date(2027, 0, 3, 12, 0), 3, true],
    [new Date(2027, 0, 4, 0, 0), 4, false],
  ])('handles a renewal on %s', (date, days, urgent) => {
    expect(getDaysUntilRenewal(date)).toBe(days);
    expect(isUrgentRenewal(date)).toBe(urgent);
  });

  it('does not modify the date passed in', () => {
    const renewal = new Date(2027, 0, 2, 18, 45);
    const original = renewal.getTime();
    getDaysUntilRenewal(renewal);
    expect(renewal.getTime()).toBe(original);
  });

  it('returns NaN and not urgent for an invalid date', () => {
    expect(getDaysUntilRenewal('not-a-date')).toBeNaN();
    expect(isUrgentRenewal('not-a-date')).toBe(false);
  });
});
