import { describe, it, expect, vi, afterEach } from 'vitest';
import { isValidElement } from 'react';
import {
  cn,
  formatCurrency,
  isSupportedCurrency,
  convertCurrency,
  convertCurrencyWithMeta,
  formatFxRateDate,
  formatDate,
  getDaysUntilRenewal,
  isUrgentRenewal,
  getCategoryColor,
  getStatusColor,
  getBillingCycleLabel,
  getSourceIcon,
} from './utils';

afterEach(() => {
  vi.useRealTimers();
});

describe('cn', () => {
  it('combines class names', () => {
    expect(cn('text-sm', 'font-bold')).toBe('text-sm font-bold');
  });

  it('ignores false and undefined values', () => {
    expect(cn('text-sm', false, undefined, 'font-bold')).toBe(
      'text-sm font-bold',
    );
  });
});

describe('formatCurrency', () => {
  it('formats USD amounts', () => {
    expect(formatCurrency(1234.5)).toBe('$1,234.50');
  });

  it('supports other currencies', () => {
    expect(formatCurrency(100, 'INR')).toContain('100.00');
  });

  it('replaces non-finite amounts with zero', () => {
    expect(formatCurrency(Infinity)).toBe('$0.00');
  });

  it('handles invalid currency codes', () => {
    expect(formatCurrency(25, 'INVALID')).toBe('25.00 INVALID');
  });
});

describe('isSupportedCurrency', () => {
  it('recognizes supported currencies without case sensitivity', () => {
    expect(isSupportedCurrency('inr')).toBe(true);
  });

  it('rejects unsupported currencies', () => {
    expect(isSupportedCurrency('XYZ')).toBe(false);
  });

  it('rejects invalid exchange rates', () => {
    expect(isSupportedCurrency('BAD', { BAD: 0 })).toBe(false);
  });
});

describe('currency conversion', () => {
  const rates = { USD: 1, INR: 80, EUR: 0.9 };

  it('converts between currencies', () => {
    expect(convertCurrency(10, 'USD', 'INR', rates)).toBe(800);
  });

  it('returns the original amount for unsupported currencies', () => {
    expect(
      convertCurrencyWithMeta(100, 'USD', 'XYZ', rates),
    ).toEqual({
      amount: 100,
      isSupported: false,
      converted: false,
    });
  });

  it('does not convert when both currencies are the same', () => {
    expect(
      convertCurrencyWithMeta(100, 'USD', 'USD', rates),
    ).toEqual({
      amount: 100,
      isSupported: true,
      converted: false,
    });
  });

  it('handles non-finite amounts safely', () => {
    expect(convertCurrency(Infinity, 'USD', 'INR', rates)).toBe(0);
  });
});

describe('formatFxRateDate', () => {
  it('formats a valid date', () => {
    expect(formatFxRateDate('2024-01-02T00:00:00')).toBe(
      'Jan 2, 2024',
    );
  });

  it('returns an empty string for missing dates', () => {
    expect(formatFxRateDate(null)).toBe('');
  });

  it('returns an empty string for invalid dates', () => {
    expect(formatFxRateDate('invalid')).toBe('');
  });
});

describe('formatDate', () => {
  it('formats Date objects', () => {
    expect(formatDate(new Date(2024, 0, 2))).toBe('Jan 2, 2024');
  });

  it('formats date strings', () => {
    expect(formatDate('2024-01-02T12:00:00')).toBe('Jan 2, 2024');
  });
});

describe('renewal dates', () => {
  it('calculates days until renewal', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2025, 0, 10, 12));

    expect(getDaysUntilRenewal(new Date(2025, 0, 13))).toBe(3);
  });

  it('identifies renewals within three days as urgent', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2025, 0, 10, 12));

    expect(isUrgentRenewal(new Date(2025, 0, 13))).toBe(true);
    expect(isUrgentRenewal(new Date(2025, 0, 14))).toBe(false);
  });

  it('does not mark past renewals as urgent', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2025, 0, 10, 12));

    expect(isUrgentRenewal(new Date(2025, 0, 9))).toBe(false);
  });
});

describe('getCategoryColor', () => {
  it('returns the entertainment category colors', () => {
    expect(getCategoryColor('entertainment')).toEqual({
      bg: 'bg-purple-500/20',
      text: 'text-purple-400',
    });
  });

  it('uses the fallback for unknown categories', () => {
    expect(getCategoryColor('unknown')).toEqual({
      bg: 'bg-gray-500/20',
      text: 'text-gray-400',
    });
  });
});

describe('getStatusColor', () => {
  it('returns active status colors', () => {
    expect(getStatusColor('active')).toEqual({
      bg: 'bg-emerald-500/20',
      text: 'text-emerald-400',
    });
  });

  it('uses active colors for unknown statuses', () => {
    expect(getStatusColor('unknown')).toEqual({
      bg: 'bg-emerald-500/20',
      text: 'text-emerald-400',
    });
  });
});

describe('getBillingCycleLabel', () => {
  it('returns readable billing cycle labels', () => {
    expect(getBillingCycleLabel('monthly')).toBe('Monthly');
    expect(getBillingCycleLabel('yearly')).toBe('Yearly');
  });

  it('returns the original value for unknown cycles', () => {
    expect(getBillingCycleLabel('quarterly')).toBe('quarterly');
  });
});

describe('getSourceIcon', () => {
  it('returns a valid React element for known sources', () => {
    expect(isValidElement(getSourceIcon('manual'))).toBe(true);
    expect(isValidElement(getSourceIcon('gmail'))).toBe(true);
    expect(isValidElement(getSourceIcon('imported'))).toBe(true);
  });

  it('returns a fallback icon for unknown sources', () => {
    expect(isValidElement(getSourceIcon('unknown'))).toBe(true);
  });
});