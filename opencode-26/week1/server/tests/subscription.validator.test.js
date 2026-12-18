import { describe, it, expect } from 'vitest';
import {
  normalizeSubscriptionInput,
  validateSubscriptionInput,
  validateCreateSubscription,
  MAX_NAME_LENGTH,
  MAX_AMOUNT,
} from '../src/validators/subscription.validator.js';

const baseValidPayload = {
  name: '  Netflix   Premium  ',
  amount: 15.999,
  currency: ' usd ',
  billingCycle: ' Monthly ',
  renewalDate: '2026-12-31',
};

describe('subscription.validator', () => {
  describe('normalizeSubscriptionInput', () => {
    it('returns null for non-plain objects', () => {
      expect(normalizeSubscriptionInput(null)).toBeNull();
      expect(normalizeSubscriptionInput([])).toBeNull();
      expect(normalizeSubscriptionInput('string')).toBeNull();
      expect(normalizeSubscriptionInput(new Date())).toBeNull();
    });

    it('trims strings, uppercases currency, lowercases enums, and defaults optional fields', () => {
      const normalized = normalizeSubscriptionInput(baseValidPayload);
      expect(normalized.name).toBe('Netflix Premium');
      expect(normalized.amount).toBe(16);
      expect(normalized.currency).toBe('USD');
      expect(normalized.billingCycle).toBe('monthly');
      expect(normalized.category).toBe('other');
      expect(normalized.isTrial).toBe(false);
      expect(normalized.source).toBe('manual');
      expect(normalized.status).toBe('active');
    });
  });

  describe('validateSubscriptionInput - valid cases', () => {
    it('accepts and normalizes a valid payload with defaults', () => {
      const res = validateSubscriptionInput(baseValidPayload);
      expect(res.valid).toBe(true);
      expect(res.errors).toEqual([]);
      expect(res.data.name).toBe('Netflix Premium');
      expect(res.data.amount).toBe(16);
      expect(res.data.currency).toBe('USD');
      expect(res.data.billingCycle).toBe('monthly');
      expect(res.data.renewalDate).toBeInstanceOf(Date);
      expect(res.data.isTrial).toBe(false);
    });

    it('accepts 0 amount for free plans and trials', () => {
      const res = validateSubscriptionInput({
        ...baseValidPayload,
        amount: 0,
        isTrial: true,
        trialEndsAt: '2027-01-15',
      });
      expect(res.valid).toBe(true);
      expect(res.data.amount).toBe(0);
      expect(res.data.isTrial).toBe(true);
      expect(res.data.trialEndsAt).toBeInstanceOf(Date);
    });
  });

  describe('validateSubscriptionInput - edge-case rejections', () => {
    it('rejects non-object request body', () => {
      const res = validateSubscriptionInput(null);
      expect(res.valid).toBe(false);
      expect(res.errors[0].code).toBe('INVALID_PAYLOAD');
    });

    it('rejects empty or overly long vendor names', () => {
      const empty = validateSubscriptionInput({ ...baseValidPayload, name: '   ' });
      expect(empty.valid).toBe(false);
      expect(empty.errors.some((e) => e.field === 'name' && e.code === 'REQUIRED')).toBe(true);

      const tooLong = validateSubscriptionInput({
        ...baseValidPayload,
        name: 'a'.repeat(MAX_NAME_LENGTH + 1),
      });
      expect(tooLong.valid).toBe(false);
      expect(tooLong.errors.some((e) => e.field === 'name' && e.code === 'MAX_LENGTH')).toBe(true);
    });

    it('rejects negative, NaN, Infinity, and oversized amounts', () => {
      for (const badAmount of [-10, Number.NaN, Number.POSITIVE_INFINITY, MAX_AMOUNT + 1]) {
        const res = validateSubscriptionInput({ ...baseValidPayload, amount: badAmount });
        expect(res.valid).toBe(false);
        expect(res.errors.some((e) => e.field === 'amount')).toBe(true);
      }
    });

    it('rejects unsupported currency codes', () => {
      const res = validateSubscriptionInput({ ...baseValidPayload, currency: 'ZZZ' });
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.field === 'currency' && e.code === 'INVALID_CURRENCY')).toBe(true);
    });

    it('rejects invalid billing cycles', () => {
      const res = validateSubscriptionInput({ ...baseValidPayload, billingCycle: 'decade' });
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.field === 'billingCycle' && e.code === 'INVALID_ENUM')).toBe(true);
    });

    it('rejects malformed and rolled-over ISO dates like 2026-02-30', () => {
      for (const badDate of ['not-a-date', '2026-02-30', '31-12-2026', '1969-12-31']) {
        const res = validateSubscriptionInput({ ...baseValidPayload, renewalDate: badDate });
        expect(res.valid).toBe(false);
        expect(res.errors.some((e) => e.field === 'renewalDate' && e.code === 'INVALID_DATE')).toBe(true);
      }
    });

    it('requires trialEndsAt when isTrial is true and rejects it when isTrial is false', () => {
      const missingTrialEnd = validateSubscriptionInput({ ...baseValidPayload, isTrial: true });
      expect(missingTrialEnd.valid).toBe(false);
      expect(missingTrialEnd.errors.some((e) => e.field === 'trialEndsAt' && e.code === 'REQUIRED')).toBe(true);

      const unexpectedTrialEnd = validateSubscriptionInput({
        ...baseValidPayload,
        isTrial: false,
        trialEndsAt: '2027-01-01',
      });
      expect(unexpectedTrialEnd.valid).toBe(false);
      expect(
        unexpectedTrialEnd.errors.some((e) => e.field === 'trialEndsAt' && e.code === 'UNEXPECTED_TRIAL_END'),
      ).toBe(true);
    });
  });

  describe('validateCreateSubscription', () => {
    it('returns null and mutates payload in place on valid input', () => {
      const payload = { ...baseValidPayload };
      const err = validateCreateSubscription(payload);
      expect(err).toBeNull();
      expect(payload.name).toBe('Netflix Premium');
      expect(payload.currency).toBe('USD');
      expect(payload.billingCycle).toBe('monthly');
    });

    it('returns error message string on invalid input', () => {
      const err = validateCreateSubscription({ ...baseValidPayload, amount: -5 });
      expect(typeof err).toBe('string');
      expect(err.length).toBeGreaterThan(0);
    });
  });
});
