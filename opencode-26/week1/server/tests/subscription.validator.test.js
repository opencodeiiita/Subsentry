import { describe, expect, it } from 'vitest';
import {
  SUPPORTED_CURRENCIES,
  normalizeSubscriptionInput,
  parseValidDate,
  validateAndNormalizeSubscription,
  validateCreateSubscription,
} from '../src/validators/subscription.validator.js';

const validBasePayload = {
  name: 'Netflix',
  amount: 15.99,
  billingCycle: 'monthly',
  renewalDate: '2026-12-31',
};

describe('subscription.validator', () => {
  describe('valid inputs and normalization', () => {
    it('accepts a minimal valid payload and fills safe optional defaults', () => {
      const result = validateAndNormalizeSubscription(validBasePayload);

      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.value).toMatchObject({
        name: 'Netflix',
        amount: 15.99,
        currency: 'USD',
        billingCycle: 'monthly',
        category: 'other',
        source: 'manual',
        status: 'active',
        isTrial: false,
      });
      expect(result.value.renewalDate).toBeInstanceOf(Date);
      expect(result.value.renewalDate.toISOString()).toBe('2026-12-31T00:00:00.000Z');
      expect(result.value.trialEndsAt).toBeUndefined();
      expect(validateCreateSubscription(validBasePayload)).toBeNull();
    });

    it('trims strings, uppercases currency codes, and lowercases enum fields', () => {
      const result = validateAndNormalizeSubscription({
        name: '  Spotify Premium  ',
        amount: 119,
        currency: '  inr ',
        billingCycle: '  YEARLY ',
        category: ' Music ',
        source: ' GMAIL ',
        status: ' PAUSED ',
        renewalDate: '2027-01-15T10:30:00Z',
      });

      expect(result.valid).toBe(true);
      expect(result.value).toMatchObject({
        name: 'Spotify Premium',
        amount: 119,
        currency: 'INR',
        billingCycle: 'yearly',
        category: 'music',
        source: 'gmail',
        status: 'paused',
        isTrial: false,
      });
      expect(result.value.renewalDate).toBeInstanceOf(Date);
    });

    it('allows zero amount for free-tier or active trial subscriptions', () => {
      const result = validateAndNormalizeSubscription({
        name: 'Notion Plus',
        amount: 0,
        billingCycle: 'monthly',
        renewalDate: new Date('2027-02-01T00:00:00Z'),
        isTrial: true,
        trialEndsAt: '2027-01-25',
      });

      expect(result.valid).toBe(true);
      expect(result.value.amount).toBe(0);
      expect(result.value.isTrial).toBe(true);
      expect(result.value.trialEndsAt).toBeInstanceOf(Date);
      expect(validateCreateSubscription({
        name: 'Notion Plus',
        amount: 0,
        billingCycle: 'monthly',
        renewalDate: '2027-02-01',
      })).toBeNull();
    });

    it('defaults blank optional currency/category/source/status safely', () => {
      const result = validateAndNormalizeSubscription({
        ...validBasePayload,
        currency: '   ',
        category: '',
        source: null,
        status: undefined,
      });

      expect(result.valid).toBe(true);
      expect(result.value.currency).toBe('USD');
      expect(result.value.category).toBe('other');
      expect(result.value.source).toBe('manual');
      expect(result.value.status).toBe('active');
    });

    it('supports all exported ISO currency codes', () => {
      for (const code of SUPPORTED_CURRENCIES) {
        const result = validateAndNormalizeSubscription({
          ...validBasePayload,
          currency: code.toLowerCase(),
        });
        expect(result.valid).toBe(true);
        expect(result.value.currency).toBe(code);
      }
    });
  });

  describe('edge-case rejections and structured errors', () => {
    it('rejects null, undefined, primitive, and array payloads', () => {
      for (const bad of [null, undefined, 'string', 42, []]) {
        const result = validateAndNormalizeSubscription(bad);
        expect(result.valid).toBe(false);
        expect(result.value).toBeNull();
        expect(result.errors[0]).toMatchObject({
          field: 'payload',
          code: 'INVALID_PAYLOAD',
        });
        expect(normalizeSubscriptionInput(bad)).toBeNull();
      }
    });

    it('rejects missing, whitespace-only, non-string, and overly long vendor names', () => {
      const whitespace = validateAndNormalizeSubscription({
        ...validBasePayload,
        name: '    ',
      });
      expect(whitespace.valid).toBe(false);
      expect(whitespace.errors).toContainEqual(
        expect.objectContaining({ field: 'name', code: 'REQUIRED' })
      );

      const nonString = validateAndNormalizeSubscription({
        ...validBasePayload,
        name: 12345,
      });
      expect(nonString.valid).toBe(false);
      expect(nonString.errors).toContainEqual(
        expect.objectContaining({ field: 'name', code: 'REQUIRED' })
      );

      const tooLong = validateAndNormalizeSubscription({
        ...validBasePayload,
        name: 'A'.repeat(121),
      });
      expect(tooLong.valid).toBe(false);
      expect(tooLong.errors).toContainEqual(
        expect.objectContaining({ field: 'name', code: 'MAX_LENGTH' })
      );
    });

    it('rejects negative, NaN, Infinity, non-numeric, and out-of-range amounts', () => {
      for (const badAmount of [-0.01, -50, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '15.99', true]) {
        const result = validateAndNormalizeSubscription({
          ...validBasePayload,
          amount: badAmount,
        });
        expect(result.valid).toBe(false);
        expect(result.errors).toContainEqual(
          expect.objectContaining({ field: 'amount', code: 'INVALID_AMOUNT' })
        );
      }

      const huge = validateAndNormalizeSubscription({
        ...validBasePayload,
        amount: 2_000_000,
      });
      expect(huge.valid).toBe(false);
      expect(huge.errors).toContainEqual(
        expect.objectContaining({ field: 'amount', code: 'AMOUNT_OUT_OF_RANGE' })
      );
    });

    it('rejects unsupported or non-string currency codes', () => {
      for (const badCurrency of ['XYZ', 'US', 'BITCOIN', 123]) {
        const result = validateAndNormalizeSubscription({
          ...validBasePayload,
          currency: badCurrency,
        });
        expect(result.valid).toBe(false);
        expect(result.errors).toContainEqual(
          expect.objectContaining({ field: 'currency', code: 'UNSUPPORTED_CURRENCY' })
        );
      }
    });

    it('rejects invalid or missing billing cycles', () => {
      const missing = validateAndNormalizeSubscription({
        ...validBasePayload,
        billingCycle: '  ',
      });
      expect(missing.valid).toBe(false);
      expect(missing.errors).toContainEqual(
        expect.objectContaining({ field: 'billingCycle', code: 'REQUIRED' })
      );

      const invalid = validateAndNormalizeSubscription({
        ...validBasePayload,
        billingCycle: 'daily',
      });
      expect(invalid.valid).toBe(false);
      expect(invalid.errors).toContainEqual(
        expect.objectContaining({ field: 'billingCycle', code: 'INVALID_BILLING_CYCLE' })
      );
    });

    it('rejects malformed dates and impossible calendar dates like 2026-02-31', () => {
      expect(parseValidDate('2026-02-31')).toBeNull();
      expect(parseValidDate('not-a-date')).toBeNull();
      expect(parseValidDate(new Date('invalid'))).toBeNull();
      expect(parseValidDate(123456)).toBeNull();

      for (const badDate of ['not-a-date', '2026-02-31', '2026-13-01', new Date('invalid'), 12345]) {
        const result = validateAndNormalizeSubscription({
          ...validBasePayload,
          renewalDate: badDate,
        });
        expect(result.valid).toBe(false);
        expect(result.errors).toContainEqual(
          expect.objectContaining({ field: 'renewalDate', code: 'INVALID_DATE' })
        );
      }
    });

    it('enforces trialEndsAt rules and validates isTrial type', () => {
      const missingTrialEnd = validateAndNormalizeSubscription({
        ...validBasePayload,
        isTrial: true,
      });
      expect(missingTrialEnd.valid).toBe(false);
      expect(missingTrialEnd.errors).toContainEqual(
        expect.objectContaining({ field: 'trialEndsAt', code: 'REQUIRED' })
      );

      const invalidTrialEnd = validateAndNormalizeSubscription({
        ...validBasePayload,
        isTrial: true,
        trialEndsAt: '2026-02-30',
      });
      expect(invalidTrialEnd.valid).toBe(false);
      expect(invalidTrialEnd.errors).toContainEqual(
        expect.objectContaining({ field: 'trialEndsAt', code: 'INVALID_DATE' })
      );

      const badTrialFlag = validateAndNormalizeSubscription({
        ...validBasePayload,
        isTrial: 'yes',
      });
      expect(badTrialFlag.valid).toBe(false);
      expect(badTrialFlag.errors).toContainEqual(
        expect.objectContaining({ field: 'isTrial', code: 'INVALID_TYPE' })
      );
    });

    it('rejects invalid optional enums (category, source, status) and aggregates multiple errors', () => {
      const result = validateAndNormalizeSubscription({
        name: '',
        amount: -10,
        currency: 'FAKE',
        billingCycle: 'quarterly',
        renewalDate: 'bad-date',
        category: 'gaming',
        source: 'telegram',
        status: 'deleted',
      });

      expect(result.valid).toBe(false);
      const fields = result.errors.map((e) => e.field);
      expect(fields).toEqual(
        expect.arrayContaining([
          'name',
          'amount',
          'currency',
          'billingCycle',
          'renewalDate',
          'category',
          'source',
          'status',
        ])
      );
      expect(typeof validateCreateSubscription({ name: '', amount: -10 })).toBe('string');
    });
  });
});
