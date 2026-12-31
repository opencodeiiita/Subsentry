import { isValidElement, type ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClipboardList, Download, Mail, Pencil } from 'lucide-react';
import {
  CURRENCY_OPTIONS,
  DEFAULT_FX_RATES,
  DEFAULT_FX_RATE_TIMESTAMP,
  cn,
  convertCurrency,
  convertCurrencyWithMeta,
  formatCurrency,
  formatDate,
  formatFxRateDate,
  getBillingCycleLabel,
  getCategoryColor,
  getDaysUntilRenewal,
  getSourceIcon,
  getStatusColor,
  isSupportedCurrency,
  isUrgentRenewal,
} from './utils';

describe('cn', () => {
  it('joins class names and ignores falsy values', () => {
    expect(cn('px-2', false, null, undefined, 'py-1')).toBe('px-2 py-1');
  });
});

describe('currency formatting', () => {
  it('formats common currencies and normalizes currency codes', () => {
    expect(formatCurrency(15.99, 'USD')).toBe('$15.99');
    expect(formatCurrency(1499, 'INR')).toBe('₹1,499.00');
    expect(formatCurrency(9.5, ' eur ')).toBe('€9.50');
  });

  it('defaults blank currency codes to USD and sanitizes non-finite amounts', () => {
    expect(formatCurrency(12, '')).toBe('$12.00');
    expect(formatCurrency(12)).toBe('$12.00');
    expect(formatCurrency(Number.NaN, 'USD')).toBe('$0.00');
    expect(formatCurrency(Number.POSITIVE_INFINITY, 'USD')).toBe('$0.00');
    expect(formatCurrency(Number.NEGATIVE_INFINITY, 'USD')).toBe('$0.00');
  });

  it('falls back without throwing for unsupported currency codes', () => {
    expect(formatCurrency(12.5, 'not_a_currency')).toBe('12.50 NOT_A_CURRENCY');
    const formatted = formatCurrency(Number.NaN, 'ZZZ');
    expect(formatted).toContain('ZZZ');
    expect(formatted).toContain('0.00');
  });
});

describe('supported currency detection', () => {
  it('recognizes supported currencies regardless of case and whitespace', () => {
    expect(isSupportedCurrency('usd')).toBe(true);
    expect(isSupportedCurrency(' INR ')).toBe(true);
    expect(isSupportedCurrency('XYZ')).toBe(false);
    expect(isSupportedCurrency('')).toBe(false);
  });

  it('rejects zero, negative, NaN, and infinite exchange rates', () => {
    expect(isSupportedCurrency('ZERO', { ZERO: 0 })).toBe(false);
    expect(isSupportedCurrency('NEG', { NEG: -1 })).toBe(false);
    expect(isSupportedCurrency('NAN', { NAN: Number.NaN })).toBe(false);
    expect(isSupportedCurrency('INF', { INF: Number.POSITIVE_INFINITY })).toBe(false);
  });

  it('keeps currency options backed by supported default rates', () => {
    expect(CURRENCY_OPTIONS.length).toBeGreaterThan(0);
    for (const option of CURRENCY_OPTIONS) {
      expect(isSupportedCurrency(option.value, DEFAULT_FX_RATES)).toBe(true);
    }
  });
});

describe('currency conversion', () => {
  it('returns unconverted metadata when source and target currencies match', () => {
    expect(convertCurrencyWithMeta(25, 'usd', ' USD ')).toEqual({
      amount: 25,
      isSupported: true,
      converted: false,
    });
    expect(convertCurrency(25, 'USD', 'USD')).toBe(25);
  });

  it('converts between supported currencies using USD base rates', () => {
    const usdToInr = convertCurrencyWithMeta(10, 'USD', 'INR');
    expect(usdToInr).toEqual({ amount: 830, isSupported: true, converted: true });

    const eurToGbp = convertCurrency(100, 'EUR', 'GBP');
    expect(eurToGbp).toBeCloseTo((100 / DEFAULT_FX_RATES.EUR) * DEFAULT_FX_RATES.GBP, 8);
  });

  it('returns the safe original amount for unsupported currencies or invalid rates', () => {
    expect(convertCurrencyWithMeta(40, 'XYZ', 'USD')).toEqual({
      amount: 40,
      isSupported: false,
      converted: false,
    });
    expect(convertCurrencyWithMeta(40, 'USD', 'ZERO', { USD: 1, ZERO: 0 })).toEqual({
      amount: 40,
      isSupported: false,
      converted: false,
    });
    expect(convertCurrencyWithMeta(40, 'USD', 'INF', { USD: 1, INF: Number.POSITIVE_INFINITY })).toEqual({
      amount: 40,
      isSupported: false,
      converted: false,
    });
    expect(convertCurrencyWithMeta(40, 'NAN', 'USD', { NAN: Number.NaN, USD: 1 })).toEqual({
      amount: 40,
      isSupported: false,
      converted: false,
    });
    expect(convertCurrencyWithMeta(40, 'USD', 'USD', { USD: Number.POSITIVE_INFINITY })).toEqual({
      amount: 40,
      isSupported: false,
      converted: false,
    });
  });

  it('coerces non-finite amounts to zero', () => {
    expect(convertCurrencyWithMeta(Number.NaN, 'USD', 'INR').amount).toBe(0);
    expect(convertCurrency(Number.POSITIVE_INFINITY, 'INR', 'USD')).toBe(0);
  });
});

describe('date helpers', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('formats FX rate timestamps and handles missing or invalid values', () => {
    expect(formatFxRateDate(DEFAULT_FX_RATE_TIMESTAMP)).toBe('Dec 1, 2026');
    expect(formatFxRateDate(null)).toBe('');
    expect(formatFxRateDate(undefined)).toBe('');
    expect(formatFxRateDate('')).toBe('');
    expect(formatFxRateDate('not-a-date')).toBe('');
  });

  it('formats Date objects and date strings', () => {
    expect(formatDate(new Date(2026, 5, 15, 12))).toBe('Jun 15, 2026');
    expect(formatDate('2026-06-15T12:00:00.000Z')).toBe('Jun 15, 2026');
  });

  it('calculates renewal day boundaries using calendar dates', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 5, 15, 12, 30));

    expect(getDaysUntilRenewal(new Date(2026, 5, 14, 23, 59))).toBe(-1);
    expect(getDaysUntilRenewal(new Date(2026, 5, 15, 23, 59))).toBe(0);
    expect(getDaysUntilRenewal(new Date(2026, 5, 18, 0, 1))).toBe(3);
    expect(getDaysUntilRenewal(new Date(2026, 5, 19, 0, 1))).toBe(4);

    expect(isUrgentRenewal(new Date(2026, 5, 14))).toBe(false);
    expect(isUrgentRenewal(new Date(2026, 5, 15))).toBe(true);
    expect(isUrgentRenewal(new Date(2026, 5, 18))).toBe(true);
    expect(isUrgentRenewal(new Date(2026, 5, 19))).toBe(false);
  });
});

describe('display helpers', () => {
  it('maps categories and falls back to other', () => {
    expect(getCategoryColor('entertainment')).toEqual({
      bg: 'bg-purple-500/20',
      text: 'text-purple-400',
    });
    expect(getCategoryColor('unknown')).toEqual(getCategoryColor('other'));
  });

  it('maps statuses and falls back to active', () => {
    expect(getStatusColor('paused')).toEqual({
      bg: 'bg-amber-500/20',
      text: 'text-amber-400',
    });
    expect(getStatusColor('cancelled')).toEqual({
      bg: 'bg-red-500/20',
      text: 'text-red-400',
    });
    expect(getStatusColor('unknown')).toEqual(getStatusColor('active'));
  });

  it('formats known billing cycles and passes unknown values through', () => {
    expect(getBillingCycleLabel('monthly')).toBe('Monthly');
    expect(getBillingCycleLabel('yearly')).toBe('Yearly');
    expect(getBillingCycleLabel('weekly')).toBe('Weekly');
    expect(getBillingCycleLabel('custom')).toBe('Custom');
    expect(getBillingCycleLabel('quarterly')).toBe('quarterly');
  });

  it('returns the matching source icon for each known source', () => {
    const manual = getSourceIcon('manual') as ReactElement;
    const gmail = getSourceIcon('gmail') as ReactElement;
    const imported = getSourceIcon('imported') as ReactElement;
    const fallback = getSourceIcon('other') as ReactElement;

    expect(isValidElement(manual)).toBe(true);
    expect(isValidElement(gmail)).toBe(true);
    expect(isValidElement(imported)).toBe(true);
    expect(isValidElement(fallback)).toBe(true);
    expect(manual.type).toBe(Pencil);
    expect(gmail.type).toBe(Mail);
    expect(imported.type).toBe(Download);
    expect(fallback.type).toBe(ClipboardList);
  });
});
