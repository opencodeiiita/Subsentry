import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

describe('client utils', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('cn', () => {
    it('joins truthy class names and ignores falsy values', () => {
      expect(cn('px-2', false, null, undefined, 'py-1', { active: true, hidden: false })).toBe(
        'px-2 py-1 active'
      );
    });
  });

  describe('formatCurrency', () => {
    it('formats standard currencies with en-US locale conventions', () => {
      expect(formatCurrency(15.99, 'USD')).toBe('$15.99');
      expect(formatCurrency(1499, 'INR')).toBe('₹1,499.00');
      expect(formatCurrency(9.5, 'EUR')).toBe('€9.50');
    });

    it('normalizes lowercase and padded currency codes and defaults empty codes to USD', () => {
      expect(formatCurrency(10, ' usd ')).toBe('$10.00');
      expect(formatCurrency(10, '')).toBe('$10.00');
    });

    it('sanitizes non-finite amounts to zero', () => {
      expect(formatCurrency(Number.NaN, 'USD')).toBe('$0.00');
      expect(formatCurrency(Number.POSITIVE_INFINITY, 'USD')).toBe('$0.00');
    });

    it('falls back cleanly for invalid currency codes', () => {
      expect(formatCurrency(12.5, 'not_a_currency')).toBe('12.50 NOT_A_CURRENCY');
    });

    it('handles negative amounts and zero-decimal currencies', () => {
      expect(formatCurrency(-42.5, 'USD')).toBe('-$42.50');
      expect(formatCurrency(1500, 'JPY')).toBe('¥1,500');
    });
  });

  describe('isSupportedCurrency', () => {
    it('recognizes supported codes case-insensitively and trims whitespace', () => {
      expect(isSupportedCurrency('USD')).toBe(true);
      expect(isSupportedCurrency(' inr ')).toBe(true);
      expect(isSupportedCurrency('ZZZ')).toBe(false);
      expect(isSupportedCurrency('')).toBe(false);
    });

    it('rejects non-positive and non-finite custom rates', () => {
      expect(isSupportedCurrency('ABC', { ABC: 0 })).toBe(false);
      expect(isSupportedCurrency('ABC', { ABC: -1.5 })).toBe(false);
      expect(isSupportedCurrency('ABC', { ABC: Number.NaN })).toBe(false);
      expect(isSupportedCurrency('ABC', { ABC: Number.POSITIVE_INFINITY })).toBe(false);
    });

    it('supports every currency exposed in CURRENCY_OPTIONS', () => {
      for (const option of CURRENCY_OPTIONS) {
        expect(isSupportedCurrency(option.value)).toBe(true);
      }
    });
  });

  describe('convertCurrencyWithMeta & convertCurrency', () => {
    it('returns unconverted amount when source and target currencies match', () => {
      expect(convertCurrencyWithMeta(25, 'usd', ' USD ')).toEqual({
        amount: 25,
        isSupported: true,
        converted: false,
      });
    });

    it('converts between supported currencies via USD base rate', () => {
      const result = convertCurrencyWithMeta(10, 'USD', 'INR');
      expect(result.isSupported).toBe(true);
      expect(result.converted).toBe(true);
      expect(result.amount).toBeCloseTo(10 * DEFAULT_FX_RATES.INR, 6);

      const eurToGbp = convertCurrency(100, 'EUR', 'GBP');
      expect(eurToGbp).toBeCloseTo((100 / DEFAULT_FX_RATES.EUR) * DEFAULT_FX_RATES.GBP, 6);
    });

    it('returns unconverted amount with isSupported=false for unknown or invalid rates', () => {
      expect(convertCurrencyWithMeta(40, 'XYZ', 'USD')).toEqual({
        amount: 40,
        isSupported: false,
        converted: false,
      });
      expect(convertCurrencyWithMeta(40, 'USD', 'BAD', { USD: 1, BAD: 0 })).toEqual({
        amount: 40,
        isSupported: false,
        converted: false,
      });
    });

    it('coerces non-finite amounts to zero', () => {
      expect(convertCurrency(Number.NaN, 'USD', 'EUR')).toBe(0);
    });

    it('supports custom FX rate tables and default USD arguments', () => {
      const customRates = { AAA: 2, BBB: 5 };
      expect(convertCurrencyWithMeta(10, 'aaa', 'bbb', customRates)).toEqual({
        amount: 25,
        isSupported: true,
        converted: true,
      });
      expect(convertCurrency(50)).toBe(50);
    });
  });

  describe('date helpers', () => {
    it('formats FX rate timestamps and returns empty string for missing or invalid values', () => {
      expect(formatFxRateDate('2026-12-01T12:00:00.000Z')).toBe('Dec 1, 2026');
      expect(formatFxRateDate(DEFAULT_FX_RATE_TIMESTAMP)).not.toBe('');
      expect(formatFxRateDate(null)).toBe('');
      expect(formatFxRateDate(undefined)).toBe('');
      expect(formatFxRateDate('')).toBe('');
      expect(formatFxRateDate('not-a-date')).toBe('');
    });

    it('formats Date objects and date strings consistently', () => {
      expect(formatDate(new Date(2026, 5, 15))).toBe('Jun 15, 2026');
      expect(formatDate('2026-06-15T12:00:00.000Z')).toBe('Jun 15, 2026');
    });

    it('computes days until renewal and urgency boundary accurately', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 11, 10, 14, 30, 0));

      const overdue = new Date(2026, 11, 9, 8, 0, 0);
      const today = new Date(2026, 11, 10, 23, 59, 0);
      const inThreeDays = new Date(2026, 11, 13, 0, 0, 0);
      const inFourDays = new Date(2026, 11, 14, 0, 0, 0);

      expect(getDaysUntilRenewal(overdue)).toBe(-1);
      expect(getDaysUntilRenewal(today)).toBe(0);
      expect(getDaysUntilRenewal(inThreeDays)).toBe(3);
      expect(getDaysUntilRenewal(inFourDays)).toBe(4);

      expect(isUrgentRenewal(overdue)).toBe(false);
      expect(isUrgentRenewal(today)).toBe(true);
      expect(isUrgentRenewal(inThreeDays)).toBe(true);
      expect(isUrgentRenewal(inFourDays)).toBe(false);
    });

    it('handles year-boundary renewal dates and ISO string inputs', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 11, 30, 9, 0, 0));

      expect(getDaysUntilRenewal(new Date(2027, 0, 2, 18, 0, 0))).toBe(3);
      expect(isUrgentRenewal(new Date(2027, 0, 2, 18, 0, 0))).toBe(true);
      expect(getDaysUntilRenewal(new Date(2027, 0, 3, 0, 0, 0))).toBe(4);
      expect(isUrgentRenewal(new Date(2027, 0, 3, 0, 0, 0))).toBe(false);
    });
  });

  describe('UI mapping helpers', () => {
    it('maps known categories and falls back to other', () => {
      expect(getCategoryColor('entertainment')).toEqual({
        bg: 'bg-purple-500/20',
        text: 'text-purple-400',
      });
      expect(getCategoryColor('music')).toEqual({
        bg: 'bg-pink-500/20',
        text: 'text-pink-400',
      });
      expect(getCategoryColor('education')).toEqual({
        bg: 'bg-blue-500/20',
        text: 'text-blue-400',
      });
      expect(getCategoryColor('productivity')).toEqual({
        bg: 'bg-green-500/20',
        text: 'text-green-400',
      });
      expect(getCategoryColor('finance')).toEqual({
        bg: 'bg-yellow-500/20',
        text: 'text-yellow-400',
      });
      expect(getCategoryColor('health')).toEqual({
        bg: 'bg-red-500/20',
        text: 'text-red-400',
      });
      expect(getCategoryColor('unknown-cat')).toEqual(getCategoryColor('other'));
    });

    it('maps known statuses and falls back to active', () => {
      expect(getStatusColor('active')).toEqual({
        bg: 'bg-emerald-500/20',
        text: 'text-emerald-400',
      });
      expect(getStatusColor('paused')).toEqual({
        bg: 'bg-amber-500/20',
        text: 'text-amber-400',
      });
      expect(getStatusColor('cancelled')).toEqual({
        bg: 'bg-red-500/20',
        text: 'text-red-400',
      });
      expect(getStatusColor('unknown-status')).toEqual(getStatusColor('active'));
    });

    it('maps billing cycle labels and passes through unknown values', () => {
      expect(getBillingCycleLabel('monthly')).toBe('Monthly');
      expect(getBillingCycleLabel('yearly')).toBe('Yearly');
      expect(getBillingCycleLabel('weekly')).toBe('Weekly');
      expect(getBillingCycleLabel('custom')).toBe('Custom');
      expect(getBillingCycleLabel('quarterly')).toBe('quarterly');
    });

    it('returns React elements for known and fallback subscription sources', () => {
      const manualIcon = getSourceIcon('manual');
      const gmailIcon = getSourceIcon('gmail');
      const importedIcon = getSourceIcon('imported');
      const fallbackIcon = getSourceIcon('other');

      expect(React.isValidElement(manualIcon)).toBe(true);
      expect(React.isValidElement(gmailIcon)).toBe(true);
      expect(React.isValidElement(importedIcon)).toBe(true);
      expect(React.isValidElement(fallbackIcon)).toBe(true);
      expect((manualIcon as React.ReactElement).type).not.toBe((gmailIcon as React.ReactElement).type);
      expect((importedIcon as React.ReactElement).type).not.toBe((fallbackIcon as React.ReactElement).type);
    });
  });
});
