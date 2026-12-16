import { describe, expect, it } from 'vitest';
import {
  validateCreateSubscription,
  validateSubscriptionPayload,
} from '../src/validators/subscription.validator.js';

const basePayload = () => ({
  name: 'Netflix',
  amount: 499,
  billingCycle: 'monthly',
  renewalDate: '2027-01-15',
});

const fieldsWithErrors = (result) => result.errors.map((e) => e.field);

describe('Subscription validator (#451)', () => {
  describe('valid inputs', () => {
    it('accepts a minimal valid payload and fills safe defaults', () => {
      const result = validateSubscriptionPayload(basePayload());

      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.value).toMatchObject({
        name: 'Netflix',
        amount: 499,
        currency: 'USD',
        billingCycle: 'monthly',
        isTrial: false,
        category: 'other',
        source: 'manual',
        status: 'active',
      });
      expect(result.value.renewalDate).toBeInstanceOf(Date);
    });

    it('accepts a zero amount (free plan)', () => {
      const result = validateSubscriptionPayload({ ...basePayload(), amount: 0 });
      expect(result.valid).toBe(true);
      expect(result.value.amount).toBe(0);
    });

    it('accepts a trial with a valid trialEndsAt', () => {
      const result = validateSubscriptionPayload({
        ...basePayload(),
        isTrial: true,
        trialEndsAt: '2027-01-01',
      });
      expect(result.valid).toBe(true);
      expect(result.value.trialEndsAt).toBeInstanceOf(Date);
    });
  });

  describe('normalization', () => {
    it('trims and collapses whitespace in the name', () => {
      const result = validateSubscriptionPayload({ ...basePayload(), name: '  Spotify   Premium ' });
      expect(result.value.name).toBe('Spotify Premium');
    });

    it('uppercases and trims currency codes', () => {
      const result = validateSubscriptionPayload({ ...basePayload(), currency: ' inr ' });
      expect(result.valid).toBe(true);
      expect(result.value.currency).toBe('INR');
    });

    it('lowercases and trims billing cycle, category, source and status', () => {
      const result = validateSubscriptionPayload({
        ...basePayload(),
        billingCycle: ' YEARLY ',
        category: 'Music',
        source: 'GMAIL',
        status: 'Paused',
      });
      expect(result.valid).toBe(true);
      expect(result.value).toMatchObject({
        billingCycle: 'yearly',
        category: 'music',
        source: 'gmail',
        status: 'paused',
      });
    });

    it('converts numeric strings to numbers and rounds to 2 decimals', () => {
      const result = validateSubscriptionPayload({ ...basePayload(), amount: ' 9.999 ' });
      expect(result.valid).toBe(true);
      expect(result.value.amount).toBe(10);
    });

    it('accepts "true"/"false" strings for isTrial', () => {
      const result = validateSubscriptionPayload({
        ...basePayload(),
        isTrial: 'true',
        trialEndsAt: '2027-01-01',
      });
      expect(result.value.isTrial).toBe(true);
    });

    it('does not mutate the input when using validateSubscriptionPayload', () => {
      const input = { ...basePayload(), currency: 'eur' };
      validateSubscriptionPayload(input);
      expect(input.currency).toBe('eur');
    });
  });

  describe('edge-case rejections', () => {
    it.each([null, undefined, 'text', 42, []])('rejects a non-object body: %s', (body) => {
      const result = validateSubscriptionPayload(body);
      expect(result.valid).toBe(false);
      expect(fieldsWithErrors(result)).toEqual(['body']);
    });

    it('reports every missing required field at once', () => {
      const result = validateSubscriptionPayload({});
      expect(result.valid).toBe(false);
      expect(fieldsWithErrors(result)).toEqual(
        expect.arrayContaining(['name', 'amount', 'billingCycle', 'renewalDate'])
      );
    });

    it.each(['', '   '])('rejects an empty or whitespace-only name: "%s"', (name) => {
      const result = validateSubscriptionPayload({ ...basePayload(), name });
      expect(fieldsWithErrors(result)).toContain('name');
    });

    it('rejects a non-string name', () => {
      const result = validateSubscriptionPayload({ ...basePayload(), name: 123 });
      expect(fieldsWithErrors(result)).toContain('name');
    });

    it('rejects an overly long name', () => {
      const result = validateSubscriptionPayload({ ...basePayload(), name: 'x'.repeat(101) });
      expect(fieldsWithErrors(result)).toContain('name');
    });

    it.each([-1, -0.01, NaN, Infinity, 'abc', '12abc', true, {}])(
      'rejects an invalid amount: %s',
      (amount) => {
        const result = validateSubscriptionPayload({ ...basePayload(), amount });
        expect(result.valid).toBe(false);
        expect(fieldsWithErrors(result)).toContain('amount');
      }
    );

    it('rejects an unrealistically large amount', () => {
      const result = validateSubscriptionPayload({ ...basePayload(), amount: 1_000_001 });
      expect(fieldsWithErrors(result)).toContain('amount');
    });

    it.each(['US', 'DOLLAR', 'XYZ', 12, '$$$'])('rejects an unsupported currency: %s', (currency) => {
      const result = validateSubscriptionPayload({ ...basePayload(), currency });
      expect(fieldsWithErrors(result)).toContain('currency');
    });

    it.each(['daily', 'month', 'annually', 5])('rejects an invalid billing cycle: %s', (billingCycle) => {
      const result = validateSubscriptionPayload({ ...basePayload(), billingCycle });
      expect(fieldsWithErrors(result)).toContain('billingCycle');
    });

    it.each(['not-a-date', '2027-13-45', {}, true])('rejects a malformed renewalDate: %s', (renewalDate) => {
      const result = validateSubscriptionPayload({ ...basePayload(), renewalDate });
      expect(fieldsWithErrors(result)).toContain('renewalDate');
    });

    it('requires trialEndsAt when isTrial is true', () => {
      const result = validateSubscriptionPayload({ ...basePayload(), isTrial: true });
      expect(fieldsWithErrors(result)).toContain('trialEndsAt');
    });

    it('rejects a malformed trialEndsAt', () => {
      const result = validateSubscriptionPayload({
        ...basePayload(),
        isTrial: true,
        trialEndsAt: 'tomorrow-ish',
      });
      expect(fieldsWithErrors(result)).toContain('trialEndsAt');
    });

    it('rejects trialEndsAt when isTrial is false', () => {
      const result = validateSubscriptionPayload({ ...basePayload(), trialEndsAt: '2027-01-01' });
      expect(fieldsWithErrors(result)).toContain('trialEndsAt');
    });

    it('rejects a non-boolean isTrial', () => {
      const result = validateSubscriptionPayload({ ...basePayload(), isTrial: 'yes' });
      expect(fieldsWithErrors(result)).toContain('isTrial');
    });

    it.each([
      ['category', 'gaming'],
      ['source', 'sms'],
      ['status', 'deleted'],
    ])('rejects an invalid %s: %s', (field, invalid) => {
      const result = validateSubscriptionPayload({ ...basePayload(), [field]: invalid });
      expect(fieldsWithErrors(result)).toContain(field);
    });

    it('returns structured { field, message } errors', () => {
      const result = validateSubscriptionPayload({ ...basePayload(), amount: -5 });
      expect(result.errors[0]).toEqual({
        field: 'amount',
        message: 'Amount must be a non-negative number',
      });
    });
  });

  describe('validateCreateSubscription (controller wrapper)', () => {
    it('returns null and normalizes the body in place for valid input', () => {
      const body = { ...basePayload(), currency: 'gbp', billingCycle: 'WEEKLY' };
      expect(validateCreateSubscription(body)).toBeNull();
      expect(body.currency).toBe('GBP');
      expect(body.billingCycle).toBe('weekly');
    });

    it('returns the first error message for invalid input', () => {
      expect(validateCreateSubscription({ ...basePayload(), name: '' })).toBe(
        'Missing required field: name'
      );
    });
  });
});
