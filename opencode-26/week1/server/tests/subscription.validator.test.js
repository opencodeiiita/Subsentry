import { describe, it, expect } from 'vitest';
import {
  validateAndNormalizeSubscription,
  validateCreateSubscription,
  parseValidDate,
  SUPPORTED_CURRENCIES,
} from '../src/validators/subscription.validator.js';
import {
  BILLING_CYCLES,
  SUBSCRIPTION_CATEGORIES,
  SUBSCRIPTION_SOURCES,
  SUBSCRIPTION_STATUS,
  DEFAULT_CURRENCY,
} from '../src/constants/subscription.constants.js';

const buildValidPayload = (overrides = {}) => ({
  name: 'Netflix',
  amount: 15.99,
  billingCycle: 'monthly',
  renewalDate: '2026-12-31T00:00:00.000Z',
  ...overrides,
});

describe('subscription.validator', () => {
  describe('valid inputs and normalization', () => {
    it('accepts a minimal valid payload and applies safe defaults', () => {
      const input = buildValidPayload();
      const result = validateAndNormalizeSubscription(input);

      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.data).toEqual({
        name: 'Netflix',
        amount: 15.99,
        currency: DEFAULT_CURRENCY,
        billingCycle: BILLING_CYCLES.MONTHLY,
        renewalDate: new Date('2026-12-31T00:00:00.000Z'),
        isTrial: false,
        category: SUBSCRIPTION_CATEGORIES.OTHER,
        source: SUBSCRIPTION_SOURCES.MANUAL,
        status: SUBSCRIPTION_STATUS.ACTIVE,
      });
    });

    it('trims strings, uppercases currency codes, and lowercases enums without mutating input', () => {
      const input = buildValidPayload({
        name: '  Spotify Premium  ',
        currency: '  inr ',
        billingCycle: '  YEARLY ',
        category: ' Music ',
        source: ' GMAIL ',
        status: ' PAUSED ',
        notes: '  Family plan shared  ',
      });
      const snapshot = { ...input };

      const result = validateAndNormalizeSubscription(input);

      expect(result.valid).toBe(true);
      expect(result.data.name).toBe('Spotify Premium');
      expect(result.data.currency).toBe('INR');
      expect(result.data.billingCycle).toBe(BILLING_CYCLES.YEARLY);
      expect(result.data.category).toBe(SUBSCRIPTION_CATEGORIES.MUSIC);
      expect(result.data.source).toBe(SUBSCRIPTION_SOURCES.GMAIL);
      expect(result.data.status).toBe(SUBSCRIPTION_STATUS.PAUSED);
      expect(result.data.notes).toBe('Family plan shared');
      expect(input).toEqual(snapshot);
    });

    it('allows zero-cost subscriptions (amount: 0) and normalizes -0 to 0', () => {
      const zeroResult = validateAndNormalizeSubscription(buildValidPayload({ amount: 0 }));
      expect(zeroResult.valid).toBe(true);
      expect(zeroResult.data.amount).toBe(0);

      const negZeroResult = validateAndNormalizeSubscription(buildValidPayload({ amount: -0 }));
      expect(negZeroResult.valid).toBe(true);
      expect(Object.is(negZeroResult.data.amount, 0)).toBe(true);
    });

    it('accepts valid trial payloads with Date instances or ISO strings', () => {
      const trialEnd = new Date('2026-12-25T00:00:00.000Z');
      const result = validateAndNormalizeSubscription(
        buildValidPayload({
          isTrial: true,
          trialEndsAt: trialEnd,
          renewalDate: new Date('2027-01-01T00:00:00.000Z'),
        })
      );

      expect(result.valid).toBe(true);
      expect(result.data.isTrial).toBe(true);
      expect(result.data.trialEndsAt).toBeInstanceOf(Date);
      expect(result.data.trialEndsAt.toISOString()).toBe('2026-12-25T00:00:00.000Z');
    });

    it('accepts every supported currency code regardless of casing', () => {
      for (const code of SUPPORTED_CURRENCIES) {
        const result = validateAndNormalizeSubscription(
          buildValidPayload({ currency: code.toLowerCase() })
        );
        expect(result.valid).toBe(true);
        expect(result.data.currency).toBe(code);
      }
    });
  });

  describe('payload and vendor name validation', () => {
    it.each([null, undefined, 'string', 42, []])(
      'rejects non-object payload: %p',
      (badPayload) => {
        const result = validateAndNormalizeSubscription(badPayload);
        expect(result.valid).toBe(false);
        expect(result.data).toBeNull();
        expect(result.errors).toHaveLength(1);
        expect(result.errors[0]).toMatchObject({
          field: 'payload',
          code: 'INVALID_PAYLOAD',
        });
      }
    );

    it('rejects missing, empty, whitespace-only, non-string, and overly long vendor names', () => {
      expect(
        validateAndNormalizeSubscription(buildValidPayload({ name: undefined })).errors
      ).toContainEqual(expect.objectContaining({ field: 'name', code: 'REQUIRED' }));

      expect(
        validateAndNormalizeSubscription(buildValidPayload({ name: '   ' })).errors
      ).toContainEqual(expect.objectContaining({ field: 'name', code: 'EMPTY_STRING' }));

      expect(
        validateAndNormalizeSubscription(buildValidPayload({ name: 12345 })).errors
      ).toContainEqual(expect.objectContaining({ field: 'name', code: 'INVALID_TYPE' }));

      expect(
        validateAndNormalizeSubscription(buildValidPayload({ name: 'A'.repeat(121) })).errors
      ).toContainEqual(expect.objectContaining({ field: 'name', code: 'MAX_LENGTH' }));
    });
  });

  describe('amount edge cases', () => {
    it.each([-1, -0.01, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '10', true])(
      'rejects invalid amount: %p',
      (badAmount) => {
        const result = validateAndNormalizeSubscription(buildValidPayload({ amount: badAmount }));
        expect(result.valid).toBe(false);
        expect(result.errors).toContainEqual(
          expect.objectContaining({ field: 'amount', code: 'INVALID_AMOUNT' })
        );
      }
    );

    it('rejects missing amount', () => {
      const result = validateAndNormalizeSubscription(buildValidPayload({ amount: undefined }));
      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({ field: 'amount', code: 'REQUIRED' })
      );
    });
  });

  describe('currency and enum edge cases', () => {
    it.each(['', '   ', 'US', 'FAKE', 'XYZ', '123'])(
      'rejects unsupported currency code: %p',
      (badCurrency) => {
        const result = validateAndNormalizeSubscription(
          buildValidPayload({ currency: badCurrency })
        );
        expect(result.valid).toBe(false);
        expect(result.errors).toContainEqual(
          expect.objectContaining({ field: 'currency', code: 'UNSUPPORTED_CURRENCY' })
        );
      }
    );

    it('rejects non-string currency', () => {
      const result = validateAndNormalizeSubscription(buildValidPayload({ currency: 840 }));
      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({ field: 'currency', code: 'INVALID_TYPE' })
      );
    });

    it.each(['daily', 'biweekly', '', '   '])(
      'rejects invalid billingCycle: %p',
      (badCycle) => {
        const result = validateAndNormalizeSubscription(
          buildValidPayload({ billingCycle: badCycle })
        );
        expect(result.valid).toBe(false);
        expect(result.errors).toContainEqual(
          expect.objectContaining({ field: 'billingCycle', code: 'INVALID_BILLING_CYCLE' })
        );
      }
    );

    it('rejects invalid optional category, source, and status values', () => {
      const result = validateAndNormalizeSubscription(
        buildValidPayload({
          category: 'crypto',
          source: 'sms',
          status: 'expired',
        })
      );

      expect(result.valid).toBe(false);
      expect(result.errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ field: 'category', code: 'INVALID_ENUM' }),
          expect.objectContaining({ field: 'source', code: 'INVALID_ENUM' }),
          expect.objectContaining({ field: 'status', code: 'INVALID_ENUM' }),
        ])
      );
    });
  });

  describe('date and trial edge cases', () => {
    it.each(['not-a-date', '', '   ', '2026-02-30', '2026-04-31', '123456', 1700000000, true, new Date('invalid')])(
      'rejects malformed renewalDate: %p',
      (badDate) => {
        const result = validateAndNormalizeSubscription(
          buildValidPayload({ renewalDate: badDate })
        );
        expect(result.valid).toBe(false);
        expect(result.errors).toContainEqual(
          expect.objectContaining({ field: 'renewalDate', code: 'INVALID_DATE' })
        );
      }
    );

    it('parses valid timezone-offset ISO timestamps accurately', () => {
      const parsed = parseValidDate('2026-03-01T01:00:00+05:30');
      expect(parsed).toBeInstanceOf(Date);
      expect(parsed.toISOString()).toBe('2026-02-28T19:30:00.000Z');
    });

    it('requires a valid trialEndsAt when isTrial is true', () => {
      const missingTrialEnd = validateAndNormalizeSubscription(
        buildValidPayload({ isTrial: true })
      );
      expect(missingTrialEnd.valid).toBe(false);
      expect(missingTrialEnd.errors).toContainEqual(
        expect.objectContaining({ field: 'trialEndsAt', code: 'REQUIRED' })
      );

      const invalidTrialEnd = validateAndNormalizeSubscription(
        buildValidPayload({ isTrial: true, trialEndsAt: '2026-02-30' })
      );
      expect(invalidTrialEnd.valid).toBe(false);
      expect(invalidTrialEnd.errors).toContainEqual(
        expect.objectContaining({ field: 'trialEndsAt', code: 'INVALID_DATE' })
      );
    });

    it('rejects non-boolean isTrial and malformed trialEndsAt even when isTrial is false', () => {
      const badFlag = validateAndNormalizeSubscription(buildValidPayload({ isTrial: 'yes' }));
      expect(badFlag.valid).toBe(false);
      expect(badFlag.errors).toContainEqual(
        expect.objectContaining({ field: 'isTrial', code: 'INVALID_TYPE' })
      );

      const badOptionalDate = validateAndNormalizeSubscription(
        buildValidPayload({ isTrial: false, trialEndsAt: 'bad-date' })
      );
      expect(badOptionalDate.valid).toBe(false);
      expect(badOptionalDate.errors).toContainEqual(
        expect.objectContaining({ field: 'trialEndsAt', code: 'INVALID_DATE' })
      );
    });
  });

  describe('structured error aggregation & validateCreateSubscription compatibility', () => {
    it('aggregates multiple structured errors for payloads with several invalid fields', () => {
      const result = validateAndNormalizeSubscription({
        name: '   ',
        amount: -50,
        currency: 'INVALID',
        billingCycle: 'hourly',
        renewalDate: '2026-02-30',
        isTrial: true,
      });

      expect(result.valid).toBe(false);
      expect(result.data).toBeNull();
      const fields = result.errors.map((err) => err.field);
      expect(fields).toEqual(
        expect.arrayContaining([
          'name',
          'amount',
          'currency',
          'billingCycle',
          'renewalDate',
          'trialEndsAt',
        ])
      );
    });

    it('returns null and normalizes mutable payloads in place via validateCreateSubscription', () => {
      const reqBody = buildValidPayload({
        name: '  Notion Plus  ',
        currency: 'eur',
        billingCycle: ' MONTHLY ',
      });

      const error = validateCreateSubscription(reqBody);

      expect(error).toBeNull();
      expect(reqBody.name).toBe('Notion Plus');
      expect(reqBody.currency).toBe('EUR');
      expect(reqBody.billingCycle).toBe('monthly');
      expect(reqBody.category).toBe(SUBSCRIPTION_CATEGORIES.OTHER);
      expect(reqBody.renewalDate).toBeInstanceOf(Date);
    });

    it('returns a clear error message string for invalid payloads via validateCreateSubscription', () => {
      const error = validateCreateSubscription(buildValidPayload({ amount: Number.NaN }));
      expect(typeof error).toBe('string');
      expect(error).toContain('Amount');
    });
  });
});