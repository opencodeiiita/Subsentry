import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  formatCurrency,
  convertCurrency,
  convertCurrencyWithMeta,
  isSupportedCurrency,
  getDaysUntilRenewal,
  isUrgentRenewal,
} from './utils';

describe('formatCurrency', () => {
  it('formats USD with two decimal places', () => {
    expect(formatCurrency(12.5, 'USD')).toBe('$12.50');
  });

  it('normalizes currency codes', () => {
    expect(formatCurrency(20, ' usd ')).toBe('$20.00');
  });

  it('handles invalid numeric amounts', () => {
    expect(formatCurrency(Number.NaN)).toBe('$0.00');
  });

  it('falls back for malformed currency codes', () => {
    expect(formatCurrency(12.5, 'INVALID')).toBe('12.50 INVALID');
  });

  it('formats negative amounts correctly', () => {
    expect(formatCurrency(-10)).toBe('-$10.00');
  });
});

describe('currency conversion', () => {
  const rates = { USD: 1, INR: 83, EUR: 0.92 };

  it('converts USD to INR', () => {
    expect(convertCurrency(10, 'USD', 'INR', rates)).toBe(830);
  });

  it('converts between two non-USD currencies', () => {
    expect(convertCurrency(83, 'INR', 'EUR', rates)).toBeCloseTo(0.92);
  });

  it('does not convert the same currency', () => {
    expect(convertCurrencyWithMeta(100, 'USD', 'USD', rates))
      .toEqual({
        amount: 100,
        isSupported: true,
        converted: false,
      });
  });

  it('handles unsupported currencies', () => {
    expect(convertCurrencyWithMeta(50, 'USD', 'XYZ', rates))
      .toEqual({
        amount: 50,
        isSupported: false,
        converted: false,
      });
  });

  it('handles non-finite amounts', () => {
    expect(convertCurrency(Number.NaN, 'USD', 'INR', rates)).toBe(0);
  });

  it('validates positive exchange rates', () => {
    expect(isSupportedCurrency(' inr ', rates)).toBe(true);
    expect(isSupportedCurrency('XYZ', rates)).toBe(false);
    expect(isSupportedCurrency('USD', { USD: 0 })).toBe(false);
  });
});

describe('renewal calculations', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2027, 0, 5, 12));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns zero for renewals due today', () => {
    expect(getDaysUntilRenewal(new Date(2027, 0, 5))).toBe(0);
  });

  it('calculates an upcoming renewal', () => {
    expect(getDaysUntilRenewal(new Date(2027, 0, 8))).toBe(3);
  });

  it('returns a negative number for overdue renewals', () => {
    expect(getDaysUntilRenewal(new Date(2027, 0, 4))).toBe(-1);
  });

  it('marks renewals due within three days as urgent', () => {
    expect(isUrgentRenewal(new Date(2027, 0, 5))).toBe(true);
    expect(isUrgentRenewal(new Date(2027, 0, 8))).toBe(true);
  });

  it('does not mark distant or overdue renewals as urgent', () => {
    expect(isUrgentRenewal(new Date(2027, 0, 9))).toBe(false);
    expect(isUrgentRenewal(new Date(2027, 0, 4))).toBe(false);
  });

  it('handles invalid renewal dates', () => {
    expect(getDaysUntilRenewal('invalid-date')).toBeNaN();
    expect(isUrgentRenewal('invalid-date')).toBe(false);
  });
});
