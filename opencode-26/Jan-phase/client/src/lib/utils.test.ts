
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  formatCurrency,
  convertCurrency,
  convertCurrencyWithMeta,
  isSupportedCurrency,
  getDaysUntilRenewal,
  isUrgentRenewal,
  formatFxRateDate,
} from './utils';

describe('formatCurrency', () => {
  it('formats USD correctly', () => {
    expect(formatCurrency(1234.5, 'USD')).toBe('$1,234.50');
  });

  it('formats INR correctly', () => {
    expect(formatCurrency(1000, 'INR')).toContain('1,000.00');
  });

  it('uses USD as the default currency', () => {
    expect(formatCurrency(100)).toBe('$100.00');
  });

  it('handles invalid amounts safely', () => {
    expect(formatCurrency(NaN, 'USD')).toBe('$0.00');
  });

  it('handles negative amounts', () => {
    expect(formatCurrency(-50, 'USD')).toBe('-$50.00');
  });
});

describe('currency conversion', () => {
  const rates = {
    USD: 1,
    INR: 83,
    EUR: 0.92,
  };

  it('converts INR to EUR', () => {
    expect(convertCurrency(8300, 'INR', 'EUR', rates)).toBeCloseTo(92);
  });

  it('returns the same amount for identical currencies', () => {
    expect(
      convertCurrencyWithMeta(100, 'USD', 'USD', rates)
    ).toEqual({
      amount: 100,
      isSupported: true,
      converted: false,
    });
  });

  it('handles unsupported currencies', () => {
    expect(
      convertCurrencyWithMeta(100, 'USD', 'XYZ', rates)
    ).toEqual({
      amount: 100,
      isSupported: false,
      converted: false,
    });
  });

  it('handles invalid amounts safely', () => {
    expect(convertCurrency(NaN, 'USD', 'INR', rates)).toBe(0);
  });

  it('supports lowercase currency codes', () => {
    expect(convertCurrency(100, 'usd', 'inr', rates)).toBe(8300);
  });

  it('checks whether a currency is supported', () => {
    expect(isSupportedCurrency('USD', rates)).toBe(true);
    expect(isSupportedCurrency('XYZ', rates)).toBe(false);
  });
});

describe('renewal calculations', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('calculates days until renewal', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 31, 12));

    expect(
      getDaysUntilRenewal(new Date(2027, 0, 3, 12))
    ).toBe(3);
  });

  it('returns negative days for expired renewals', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 31, 12));

    expect(
      getDaysUntilRenewal(new Date(2026, 11, 30, 12))
    ).toBe(-1);
  });

  it('identifies renewals within three days as urgent', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 31, 12));

    expect(
      isUrgentRenewal(new Date(2027, 0, 2, 12))
    ).toBe(true);
  });

  it('does not identify expired renewals as urgent', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 31, 12));

    expect(
      isUrgentRenewal(new Date(2026, 11, 30, 12))
    ).toBe(false);
  });
});

describe('formatFxRateDate', () => {
  it('formats a valid date', () => {
    expect(
      formatFxRateDate('2026-12-01T00:00:00.000Z')
    ).toBe('Dec 1, 2026');
  });

  it('returns an empty string for missing dates', () => {
    expect(formatFxRateDate()).toBe('');
    expect(formatFxRateDate(null)).toBe('');
  });

  it('returns an empty string for invalid dates', () => {
    expect(formatFxRateDate('invalid-date')).toBe('');
  });
});
