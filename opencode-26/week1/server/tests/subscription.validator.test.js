import { describe, expect, it } from 'vitest';
import {
  validateCreateSubscription,
  validateSubscriptionPayload,
} from '../src/validators/subscription.validator.js';

const valid = {
  name: 'Netflix',
  amount: 649,
  currency: 'INR',
  billingCycle: 'monthly',
  renewalDate: '2027-01-15',
};

const errorsFor = (data) => validateSubscriptionPayload(data).errors;
const fieldsWithErrors = (data) => errorsFor(data).map((e) => e.field);

describe('valid payloads', () => {
  it('accepts a minimal subscription and fills in safe defaults', () => {
    const { value, errors } = validateSubscriptionPayload({
      name: 'Spotify',
      amount: 119,
      billingCycle: 'monthly',
      renewalDate: '2027-01-01',
    });

    expect(errors).toEqual([]);
    expect(value).toEqual({
      name: 'Spotify',
      amount: 119,
      currency: 'USD',
      billingCycle: 'monthly',
      renewalDate: new Date('2027-01-01T00:00:00.000Z'),
      isTrial: false,
      category: 'other',
      source: 'manual',
      status: 'active',
    });
  });

  it('accepts a free plan (amount 0)', () => {
    expect(errorsFor({ ...valid, amount: 0 })).toEqual([]);
  });

  it('accepts a trial that ends on or before the renewal date', () => {
    const { value, errors } = validateSubscriptionPayload({
      ...valid,
      isTrial: true,
      trialEndsAt: '2027-01-15',
    });

    expect(errors).toEqual([]);
    expect(value.isTrial).toBe(true);
    expect(value.trialEndsAt).toEqual(new Date('2027-01-15T00:00:00.000Z'));
  });
});

describe('normalisation', () => {
  it('trims the name and collapses inner spaces', () => {
    expect(validateSubscriptionPayload({ ...valid, name: '  Amazon   Prime  ' }).value.name).toBe('Amazon Prime');
  });

  it('upper-cases and trims currency codes', () => {
    expect(validateSubscriptionPayload({ ...valid, currency: ' eur ' }).value.currency).toBe('EUR');
  });

  it('lower-cases billing cycle, category, source and status', () => {
    const { value } = validateSubscriptionPayload({
      ...valid,
      billingCycle: ' Yearly ',
      category: 'MUSIC',
      source: 'Gmail',
      status: 'PAUSED',
    });

    expect(value).toMatchObject({ billingCycle: 'yearly', category: 'music', source: 'gmail', status: 'paused' });
  });

  it('turns numeric strings into numbers rounded to paise/cents', () => {
    expect(validateSubscriptionPayload({ ...valid, amount: ' 9.999 ' }).value.amount).toBe(10);
    expect(validateSubscriptionPayload({ ...valid, amount: 12.345 }).value.amount).toBe(12.35);
  });

  it('accepts "true"/"false" strings for isTrial', () => {
    const { value } = validateSubscriptionPayload({ ...valid, isTrial: 'false' });
    expect(value.isTrial).toBe(false);
  });

  it('accepts full ISO timestamps, Date objects and epoch milliseconds', () => {
    const when = new Date('2027-03-01T10:30:00.000Z');
    for (const renewalDate of ['2027-03-01T10:30:00.000Z', when, when.getTime()]) {
      expect(validateSubscriptionPayload({ ...valid, renewalDate }).value.renewalDate).toEqual(when);
    }
  });

  it('drops fields it does not know, such as userId or _id', () => {
    const { value } = validateSubscriptionPayload({ ...valid, userId: 'someone-else', _id: 'x', isAdmin: true });

    expect(value).not.toHaveProperty('userId');
    expect(value).not.toHaveProperty('_id');
    expect(value).not.toHaveProperty('isAdmin');
  });

  it('drops trialEndsAt when the subscription is not a trial', () => {
    const { value } = validateSubscriptionPayload({ ...valid, isTrial: false, trialEndsAt: '2027-01-01' });
    expect(value).not.toHaveProperty('trialEndsAt');
  });
});

describe('rejected payloads', () => {
  it.each([undefined, null, 'Netflix', 42, []])('rejects a body that is not an object: %j', (body) => {
    expect(errorsFor(body)).toEqual([{ field: 'body', message: 'Request body must be a JSON object' }]);
  });

  it('lists every missing required field at once', () => {
    expect(errorsFor({})).toEqual([
      { field: 'name', message: 'name is required' },
      { field: 'amount', message: 'amount is required' },
      { field: 'billingCycle', message: 'billingCycle is required' },
      { field: 'renewalDate', message: 'renewalDate is required' },
    ]);
  });

  it.each(['', '   ', null])('rejects an empty vendor name: %j', (name) => {
    expect(fieldsWithErrors({ ...valid, name })).toEqual(['name']);
  });

  it('rejects names that are not text or are too long', () => {
    expect(fieldsWithErrors({ ...valid, name: 123 })).toEqual(['name']);
    expect(fieldsWithErrors({ ...valid, name: 'x'.repeat(101) })).toEqual(['name']);
  });

  it.each([
    [-1, 'amount cannot be negative'],
    [Number.NaN, 'amount must be a number'],
    [Number.POSITIVE_INFINITY, 'amount must be a number'],
    ['12abc', 'amount must be a number'],
    [true, 'amount must be a number'],
    [2_000_000, 'amount cannot be more than 1000000'],
  ])('rejects the amount %j', (amount, message) => {
    expect(errorsFor({ ...valid, amount })).toEqual([{ field: 'amount', message }]);
  });

  it.each(['JPY', 'RUPEES', 'US', 7])('rejects the unsupported currency %j', (currency) => {
    expect(fieldsWithErrors({ ...valid, currency })).toEqual(['currency']);
  });

  it.each(['daily', 'month', 'every 2 weeks'])('rejects the billing cycle %j', (billingCycle) => {
    expect(errorsFor({ ...valid, billingCycle })).toEqual([
      { field: 'billingCycle', message: 'billingCycle must be one of: monthly, yearly, weekly, custom' },
    ]);
  });

  it.each(['2026-02-30', '2026-13-01', 'next friday', '15/01/2027', {}])('rejects the malformed date %j', (renewalDate) => {
    expect(fieldsWithErrors({ ...valid, renewalDate })).toEqual(['renewalDate']);
  });

  it('requires trialEndsAt for trials and checks it', () => {
    expect(errorsFor({ ...valid, isTrial: true })).toEqual([
      { field: 'trialEndsAt', message: 'trialEndsAt is required when isTrial is true' },
    ]);
    expect(fieldsWithErrors({ ...valid, isTrial: true, trialEndsAt: 'soon' })).toEqual(['trialEndsAt']);
    expect(errorsFor({ ...valid, isTrial: true, trialEndsAt: '2027-02-01' })).toEqual([
      { field: 'trialEndsAt', message: 'trialEndsAt cannot be after renewalDate' },
    ]);
  });

  it('rejects isTrial values that are not booleans', () => {
    expect(fieldsWithErrors({ ...valid, isTrial: 'yes' })).toEqual(['isTrial']);
  });

  it('rejects unknown category, source and status values', () => {
    expect(fieldsWithErrors({ ...valid, category: 'gaming', source: 'sms', status: 'deleted' })).toEqual([
      'category',
      'source',
      'status',
    ]);
  });
});

describe('validateCreateSubscription (used before this change)', () => {
  it('still returns null for a valid payload and the first message otherwise', () => {
    expect(validateCreateSubscription(valid)).toBeNull();
    expect(validateCreateSubscription({ ...valid, amount: -5 })).toBe('amount cannot be negative');
  });
});
