import { describe, expect, it } from 'vitest';
import {
  MAX_AMOUNT,
  MAX_NAME_LENGTH,
  MAX_NOTES_LENGTH,
  normalizeSubscriptionInput,
  parseValidDate,
  validateCreateSubscription,
  validateSubscriptionInput,
} from '../src/validators/subscription.validator.js';

const basePayload = () => ({
  name: 'Netflix',
  amount: 15.99,
  billingCycle: 'monthly',
  renewalDate: '2026-06-15',
});

describe('Subscription Validator & Edge-Case Normalization (#451)', () => {
  describe('valid payloads and normalization', () => {
    it('normalizes vendor whitespace, currency casing, enum casing, amounts, notes, and defaults', () => {
      const input = {
        name: '   YouTube   Premium  ',
        amount: 12.345,
        currency: ' inr ',
        billingCycle: '  YEARLY ',
        category: ' Entertainment ',
        renewalDate: '2026-08-15T10:30:00.000Z',
        source: ' GMAIL ',
        status: ' Paused ',
        notes: '  Family plan shared  ',
      };

      const result = validateSubscriptionInput(input);

      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.data).toEqual({
        name: 'YouTube Premium',
        amount: 12.35,
        currency: 'INR',
        billingCycle: 'yearly',
        category: 'entertainment',
        renewalDate: new Date('2026-08-15T10:30:00.000Z'),
        isTrial: false,
        source: 'gmail',
        status: 'paused',
        notes: 'Family plan shared',
      });
      // Original caller payload must remain unmutated for pure validator
      expect(input.name).toBe('   YouTube   Premium  ');
      expect(input.currency).toBe(' inr ');
    });

    it('fills safe defaults when optional fields are omitted or null', () => {
      const result = validateSubscriptionInput({
        ...basePayload(),
        currency: null,
        category: undefined,
        source: null,
        status: undefined,
        isTrial: null,
      });

      expect(result.valid).toBe(true);
      expect(result.data).toMatchObject({
        currency: 'USD',
        category: 'other',
        source: 'manual',
        status: 'active',
        isTrial: false,
      });
      expect(result.data).not.toHaveProperty('trialEndsAt');
      expect(result.data).not.toHaveProperty('notes');
    });

    it('accepts amount = 0 and normalizes -0 to +0 for free tier or trial subscriptions', () => {
      const result = validateSubscriptionInput({
        name: 'Notion Plus Trial',
        amount: 0,
        billingCycle: 'monthly',
        renewalDate: '2026-07-01',
        isTrial: true,
        trialEndsAt: '2026-06-30',
      });

      expect(result.valid).toBe(true);
      expect(result.data.amount).toBe(0);
      expect(result.data.isTrial).toBe(true);
      expect(result.data.trialEndsAt).toEqual(new Date('2026-06-30T00:00:00.000Z'));

      const negZeroResult = validateSubscriptionInput({ ...basePayload(), amount: -0 });
      expect(negZeroResult.valid).toBe(true);
      expect(Object.is(negZeroResult.data.amount, 0)).toBe(true);
    });

    it('accepts leap day, Date instances, and timezone-offset ISO timestamps', () => {
      const result = validateSubscriptionInput({
        name: 'Linear',
        amount: 8,
        billingCycle: 'monthly',
        renewalDate: new Date('2028-02-29T00:00:00.000Z'),
      });

      expect(result.valid).toBe(true);
      expect(result.data.renewalDate).toEqual(new Date('2028-02-29T00:00:00.000Z'));

      const offsetDate = parseValidDate('2026-03-01T01:00:00+05:30');
      expect(offsetDate).toBeInstanceOf(Date);
      expect(offsetDate.toISOString()).toBe('2026-02-28T19:30:00.000Z');
    });

    it('supports normalizeSubscriptionInput helper directly for pre-sanitization', () => {
      expect(normalizeSubscriptionInput(null)).toBeNull();
      expect(
        normalizeSubscriptionInput({
          name: '  Spotify  ',
          amount: 9.994,
          currency: 'eur',
          billingCycle: 'MONTHLY',
          renewalDate: '2026-09-01',
          notes: '  Student discount  ',
        })
      ).toMatchObject({
        name: 'Spotify',
        amount: 9.99,
        currency: 'EUR',
        billingCycle: 'monthly',
        category: 'other',
        source: 'manual',
        status: 'active',
        isTrial: false,
        notes: 'Student discount',
      });
    });
  });

  describe('edge-case rejections and structured errors', () => {
    it.each([
      { label: 'null', payload: null },
      { label: 'undefined', payload: undefined },
      { label: 'array', payload: [] },
      { label: 'string', payload: 'string' },
      { label: 'number', payload: 42 },
      { label: 'Date instance', payload: new Date() },
    ])('rejects non-object payload ($label) cleanly without throwing', ({ payload }) => {
      const result = validateSubscriptionInput(payload);
      expect(result.valid).toBe(false);
      expect(result.data).toBeNull();
      expect(result.errors[0]).toMatchObject({
        field: 'body',
        code: 'INVALID_PAYLOAD',
      });
    });

    it('rejects empty, whitespace-only, non-string, and oversized vendor names', () => {
      for (const badName of ['', '   \t\n ', 12345, { text: 'Netflix' }, 'A'.repeat(MAX_NAME_LENGTH + 1)]) {
        const result = validateSubscriptionInput({
          ...basePayload(),
          name: badName,
        });
        expect(result.valid).toBe(false);
        expect(result.errors.some((e) => e.field === 'name')).toBe(true);
      }
    });

    it('rejects negative, NaN, Infinity, non-numeric, and excessive amounts', () => {
      for (const badAmount of [-0.01, -50, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '15.99', true, MAX_AMOUNT + 1]) {
        const result = validateSubscriptionInput({
          ...basePayload(),
          amount: badAmount,
        });
        expect(result.valid).toBe(false);
        expect(result.errors.some((e) => e.field === 'amount')).toBe(true);
      }
    });

    it('rejects unsupported, malformed, and non-string currency codes', () => {
      for (const badCurrency of ['', '   ', 'US', 'USDA', 'ZZZ', 'RUPEE', '$', 840]) {
        const result = validateSubscriptionInput({
          ...basePayload(),
          currency: badCurrency,
        });
        expect(result.valid).toBe(false);
        expect(result.errors.some((e) => e.field === 'currency')).toBe(true);
      }
    });

    it('rejects invalid enums across billingCycle, category, source, and status', () => {
      const result = validateSubscriptionInput({
        ...basePayload(),
        billingCycle: 'biweekly',
        category: 'gaming',
        source: 'slack',
        status: 'expired',
      });

      expect(result.valid).toBe(false);
      expect(result.errors.map((e) => e.field)).toEqual([
        'billingCycle',
        'category',
        'source',
        'status',
      ]);
      for (const err of result.errors) {
        expect(err.code).toBe('INVALID_ENUM');
      }
    });

    it('rejects impossible calendar dates and malformed date strings', () => {
      for (const badDate of [
        '',
        'next-tuesday',
        '2026-02-29', // 2026 is not a leap year
        '2026-02-30',
        '2026-04-31',
        '2026-13-01',
        '2026-00-10',
        '15-06-2026',
        1770000000000,
        new Date('invalid'),
      ]) {
        const result = validateSubscriptionInput({
          ...basePayload(),
          renewalDate: badDate,
        });
        expect(result.valid).toBe(false);
        expect(result.errors.some((e) => e.field === 'renewalDate')).toBe(true);
      }
    });

    it('enforces trial consistency between isTrial and trialEndsAt', () => {
      const missingTrialEnd = validateSubscriptionInput({
        ...basePayload(),
        isTrial: true,
      });
      expect(missingTrialEnd.valid).toBe(false);
      expect(missingTrialEnd.errors[0]).toMatchObject({
        field: 'trialEndsAt',
        code: 'REQUIRED',
      });

      const invalidTrialDate = validateSubscriptionInput({
        ...basePayload(),
        isTrial: true,
        trialEndsAt: '2026-02-30',
      });
      expect(invalidTrialDate.valid).toBe(false);
      expect(invalidTrialDate.errors[0]).toMatchObject({
        field: 'trialEndsAt',
        code: 'INVALID_DATE',
      });

      const unexpectedTrialDate = validateSubscriptionInput({
        ...basePayload(),
        isTrial: false,
        trialEndsAt: '2026-06-01',
      });
      expect(unexpectedTrialDate.valid).toBe(false);
      expect(unexpectedTrialDate.errors[0]).toMatchObject({
        field: 'trialEndsAt',
        code: 'UNEXPECTED_TRIAL_END',
      });

      const badTrialFlag = validateSubscriptionInput({
        ...basePayload(),
        isTrial: 'yes',
      });
      expect(badTrialFlag.valid).toBe(false);
      expect(badTrialFlag.errors[0]).toMatchObject({
        field: 'isTrial',
        code: 'INVALID_TYPE',
      });
    });

    it('rejects non-string and oversized notes', () => {
      const nonStringNotes = validateSubscriptionInput({
        ...basePayload(),
        notes: 12345,
      });
      expect(nonStringNotes.valid).toBe(false);
      expect(nonStringNotes.errors[0]).toMatchObject({
        field: 'notes',
        code: 'INVALID_TYPE',
      });

      const longNotes = validateSubscriptionInput({
        ...basePayload(),
        notes: 'A'.repeat(MAX_NOTES_LENGTH + 1),
      });
      expect(longNotes.valid).toBe(false);
      expect(longNotes.errors[0]).toMatchObject({
        field: 'notes',
        code: 'MAX_LENGTH',
      });
    });

    it('collects multiple field errors in a single validation pass', () => {
      const result = validateSubscriptionInput({
        name: '  ',
        amount: -10,
        currency: 'XXX',
        billingCycle: 'quarterly',
        renewalDate: '2026-02-31',
      });

      expect(result.valid).toBe(false);
      expect(result.errors.map((e) => e.field)).toEqual([
        'name',
        'amount',
        'currency',
        'billingCycle',
        'renewalDate',
      ]);
    });
  });

  describe('validateCreateSubscription backward compatibility', () => {
    it('returns null and mutates payload with normalized values when valid', () => {
      const payload = {
        name: '  Figma Pro  ',
        amount: 0,
        currency: 'eur',
        billingCycle: ' MONTHLY ',
        renewalDate: '2026-07-10',
      };

      const err = validateCreateSubscription(payload);

      expect(err).toBeNull();
      expect(payload).toMatchObject({
        name: 'Figma Pro',
        amount: 0,
        currency: 'EUR',
        billingCycle: 'monthly',
        category: 'other',
        source: 'manual',
        status: 'active',
        isTrial: false,
      });
      expect(payload.renewalDate).toEqual(new Date('2026-07-10T00:00:00.000Z'));
    });

    it('does not throw when given a frozen valid payload', () => {
      const frozen = Object.freeze({ ...basePayload() });
      expect(validateCreateSubscription(frozen)).toBeNull();
    });

    it('returns clear first error message string when invalid', () => {
      expect(validateCreateSubscription({ ...basePayload(), amount: -5 })).toBe(
        'Amount must be a non-negative number'
      );
      expect(validateCreateSubscription(null)).toBe('Request body must be a plain object');
    });
  });
});