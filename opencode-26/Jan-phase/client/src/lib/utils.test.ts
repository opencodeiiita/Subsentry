import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isValidElement } from 'react';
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
  it('merges conditional classes and ignores falsy values', () => {
    expect(cn('px-2 py-1', false && 'hidden', undefined, null, 'text-sm')).toBe(
      'px-2 py-1 text-sm'
    );
  });
});

describe('formatCurrency', () => {
  it('formats standard ISO currencies and normalizes casing/whitespace', () => {
    expect(formatCurrency(15.99, 'USD')).toBe('$15.99');
    expect(formatCurrency(499, ' inr ')).toContain('499.00');
    expect(formatCurrency(9.5, 'eur')).toContain('9.50');
  });

  it('defaults blank or missing currency to USD and guards non-finite amounts', () => {
    expect(formatCurrency(Number.NaN, 'USD')).toBe('$0.00');
    expect(formatCurrency(Number.POSITIVE_INFINITY, 'USD')).toBe('$0.00');
    expect(formatCurrency(Number.NEGATIVE_INFINITY, 'USD')).toBe('$0.00');
    expect(formatCurrency(12, '   ')).toBe('$12.00');
    expect(formatCurrency(12)).toBe('$12.00');
  });

  it('falls back gracefully for unsupported currency codes instead of throwing', () => {
    expect(formatCurrency(42.5, 'INVALID')).toBe('42.50 INVALID');
    expect(formatCurrency(Number.NaN, 'INVALID')).toBe('0.00 INVALID');
    expect(formatCurrency(Number.NaN, 'ZZZ')).toContain('0.00');
  });
});

describe('isSupportedCurrency', () => {
  it('recognizes supported currencies regardless of case or whitespace', () => {
    expect(isSupportedCurrency('usd')).toBe(true);
    expect(isSupportedCurrency('  INR ')).toBe(true);
    expect(isSupportedCurrency('EUR')).toBe(true);
  });

  it('rejects unknown currencies and invalid rates', () => {
    expect(isSupportedCurrency('XYZ')).toBe(false);
    expect(isSupportedCurrency('')).toBe(false);
    expect(isSupportedCurrency('   ')).toBe(false);
    expect(isSupportedCurrency('BAD', { BAD: 0 })).toBe(false);
    expect(isSupportedCurrency('NEG', { NEG: -1 })).toBe(false);
    expect(isSupportedCurrency('INF', { INF: Number.POSITIVE_INFINITY })).toBe(false);
    expect(isSupportedCurrency('NAN', { NAN: Number.NaN })).toBe(false);
  });
});

describe('convertCurrencyWithMeta and convertCurrency', () => {
  it('returns unconverted metadata when source and target currencies match', () => {
    expect(convertCurrencyWithMeta(25, 'usd', ' USD ')).toEqual({
      amount: 25,
      isSupported: true,
      converted: false,
    });
    expect(convertCurrency(25, 'USD', 'USD')).toBe(25);
  });

  it('converts accurately across currencies via USD base rates', () => {
    const inrToUsd = convertCurrencyWithMeta(830, 'INR', 'USD', DEFAULT_FX_RATES);
    expect(inrToUsd.isSupported).toBe(true);
    expect(inrToUsd.converted).toBe(true);
    expect(inrToUsd.amount).toBeCloseTo(10, 6);

    const usdToEur = convertCurrencyWithMeta(10, 'USD', 'EUR', DEFAULT_FX_RATES);
    expect(usdToEur.isSupported).toBe(true);
    expect(usdToEur.converted).toBe(true);
    expect(usdToEur.amount).toBeCloseTo(9.2, 6);

    expect(convertCurrency(830, ' inr ', ' eur ', DEFAULT_FX_RATES)).toBeCloseTo(9.2, 6);
  });

  it('returns original safe amount with isSupported=false for unsupported currencies or invalid rates', () => {
    expect(convertCurrencyWithMeta(100, 'XYZ', 'USD')).toEqual({
      amount: 100,
      isSupported: false,
      converted: false,
    });
    expect(convertCurrencyWithMeta(100, 'USD', 'XYZ')).toEqual({
      amount: 100,
      isSupported: false,
      converted: false,
    });
    expect(convertCurrencyWithMeta(50, 'USD', 'ZERO', { USD: 1, ZERO: 0 })).toEqual({
      amount: 50,
      isSupported: false,
      converted: false,
    });
  });

  it('coerces non-finite amounts to 0 without producing NaN', () => {
    const result = convertCurrencyWithMeta(Number.NaN, 'USD', 'EUR');
    expect(result).toEqual({ amount: 0, isSupported: true, converted: true });
    expect(Number.isNaN(result.amount)).toBe(false);
    expect(convertCurrency(Number.POSITIVE_INFINITY, 'INR', 'USD')).toBe(0);
  });
});

describe('formatFxRateDate and formatDate', () => {
  it('formats valid FX rate timestamps and returns empty string for invalid or missing inputs', () => {
    expect(formatFxRateDate(DEFAULT_FX_RATE_TIMESTAMP)).toMatch(/2026/);
    expect(formatFxRateDate(null)).toBe('');
    expect(formatFxRateDate(undefined)).toBe('');
    expect(formatFxRateDate('')).toBe('');
    expect(formatFxRateDate('not-a-date')).toBe('');
  });

  it('formats Date instances and date strings', () => {
    const sample = new Date(2026, 5, 15, 12, 0, 0);
    expect(formatDate(sample)).toBe('Jun 15, 2026');
    expect(formatDate(sample.toISOString())).toMatch(/Jun 1[456], 2026/);
  });
});

describe('getDaysUntilRenewal and isUrgentRenewal', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 5, 15, 12, 0, 0));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('calculates calendar day differences accurately around today', () => {
    expect(getDaysUntilRenewal(new Date(2026, 5, 15, 23, 59, 0))).toBe(0);
    expect(getDaysUntilRenewal(new Date(2026, 5, 16, 0, 5, 0))).toBe(1);
    expect(getDaysUntilRenewal(new Date(2026, 5, 18, 9, 0, 0))).toBe(3);
    expect(getDaysUntilRenewal(new Date(2026, 5, 14, 10, 0, 0))).toBe(-1);
  });

  it('flags renewals within 0 to 3 days as urgent and excludes past or distant dates', () => {
    expect(isUrgentRenewal(new Date(2026, 5, 15, 12, 0, 0))).toBe(true);
    expect(isUrgentRenewal(new Date(2026, 5, 16, 12, 0, 0))).toBe(true);
    expect(isUrgentRenewal(new Date(2026, 5, 18, 12, 0, 0))).toBe(true);
    expect(isUrgentRenewal(new Date(2026, 5, 19, 12, 0, 0))).toBe(false);
    expect(isUrgentRenewal(new Date(2026, 5, 14, 12, 0, 0))).toBe(false);
  });
});

describe('category, status, billing cycle, and source helpers', () => {
  it('returns configured category colors and falls back to other', () => {
    expect(getCategoryColor('entertainment')).toEqual({
      bg: 'bg-purple-500/20',
      text: 'text-purple-400',
    });
    expect(getCategoryColor('music')).toEqual({
      bg: 'bg-pink-500/20',
      text: 'text-pink-400',
    });
    expect(getCategoryColor('unknown')).toEqual(getCategoryColor('other'));
  });

  it('returns configured status colors and falls back to active', () => {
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

  it('returns human-readable billing cycle labels and falls back to input', () => {
    expect(getBillingCycleLabel('monthly')).toBe('Monthly');
    expect(getBillingCycleLabel('yearly')).toBe('Yearly');
    expect(getBillingCycleLabel('weekly')).toBe('Weekly');
    expect(getBillingCycleLabel('custom')).toBe('Custom');
    expect(getBillingCycleLabel('quarterly')).toBe('quarterly');
  });

  it('returns expected Lucide icon elements for known and fallback sources', () => {
    const manual = getSourceIcon('manual');
    const gmail = getSourceIcon('gmail');
    const imported = getSourceIcon('imported');
    const fallback = getSourceIcon('other');

    expect(isValidElement(manual) && manual.type).toBe(Pencil);
    expect(isValidElement(gmail) && gmail.type).toBe(Mail);
    expect(isValidElement(imported) && imported.type).toBe(Download);
    expect(isValidElement(fallback) && fallback.type).toBe(ClipboardList);
  });

  it('exports valid CURRENCY_OPTIONS backed by DEFAULT_FX_RATES', () => {
    expect(CURRENCY_OPTIONS.length).toBeGreaterThan(0);
    for (const option of CURRENCY_OPTIONS) {
      expect(isSupportedCurrency(option.value, DEFAULT_FX_RATES)).toBe(true);
    }
  });
});
