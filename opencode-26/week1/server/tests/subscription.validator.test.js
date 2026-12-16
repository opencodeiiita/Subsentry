import { describe, expect, it, vi } from 'vitest';
import { createSubscription } from '../src/controllers/subscription.controller.js';
import { Subscription } from '../src/models/Subscription.js';
import {
  normalizeSubscription,
  validateCreateSubscription,
} from '../src/validators/subscription.validator.js';

const valid = (overrides = {}) => ({
  name: 'Netflix',
  amount: 15.49,
  billingCycle: 'monthly',
  renewalDate: '2027-01-15',
  ...overrides,
});
const fieldsOf = (data) => normalizeSubscription(data).errors.map((error) => error.field);

describe('valid payloads', () => {
  it('fills in safe defaults for missing optional fields', () => {
    expect(normalizeSubscription(valid())).toEqual({
      errors: [],
      value: {
        name: 'Netflix',
        amount: 15.49,
        currency: 'USD',
        billingCycle: 'monthly',
        category: 'other',
        source: 'manual',
        status: 'active',
        renewalDate: new Date('2027-01-15'),
        isTrial: false,
      },
    });
  });

  it('trims text, uppercases the currency and lowercases enum values', () => {
    const { value } = normalizeSubscription(
      valid({ name: '  Spotify  ', currency: ' inr ', billingCycle: ' Yearly ', category: 'MUSIC' })
    );
    expect(value).toMatchObject({
      name: 'Spotify',
      currency: 'INR',
      billingCycle: 'yearly',
      category: 'music',
    });
  });

  it('accepts an amount of 0, such as a free trial', () => {
    expect(normalizeSubscription(valid({ amount: 0 })).value.amount).toBe(0);
  });

  it('treats null and blank optional fields as missing', () => {
    const { value, errors } = normalizeSubscription(
      valid({ currency: '', category: null, isTrial: null, trialEndsAt: '  ' })
    );
    expect(errors).toEqual([]);
    expect(value).toMatchObject({ currency: 'USD', category: 'other', isTrial: false });
    expect(value).not.toHaveProperty('trialEndsAt');
  });

  it('accepts a full timestamp, a Date and 29 February in a leap year', () => {
    for (const renewalDate of ['2027-01-15T10:30:00.000Z', new Date('2027-01-15'), '2028-02-29']) {
      expect(fieldsOf(valid({ renewalDate }))).toEqual([]);
    }
  });

  it('keeps the trial end date for a trial', () => {
    const { value } = normalizeSubscription(valid({ isTrial: true, trialEndsAt: '2027-01-10' }));
    expect(value).toMatchObject({ isTrial: true, trialEndsAt: new Date('2027-01-10') });
  });

  it('drops fields a client must not set and leaves the input unchanged', () => {
    const input = valid({ name: ' Netflix ', _id: 'x', userId: 'someone-else', createdAt: 'x' });
    const copy = structuredClone(input);
    const { value } = normalizeSubscription(input);
    for (const field of ['_id', 'userId', 'createdAt']) expect(value).not.toHaveProperty(field);
    expect(input).toEqual(copy);
  });
});

describe('rejected payloads', () => {
  it.each(['name', 'amount', 'billingCycle', 'renewalDate'])('requires %s', (field) => {
    for (const empty of [undefined, null, '   ']) {
      expect(normalizeSubscription(valid({ [field]: empty }))).toEqual({
        value: null,
        errors: [{ field, message: `Missing required field: ${field}` }],
      });
    }
  });

  it.each([
    ['name', 42],
    ['name', 'x'.repeat(201)],
    ['amount', -1],
    ['amount', NaN],
    ['amount', Infinity],
    ['amount', '15.49'],
    ['currency', 'RUPEES'],
    ['currency', 'ZZZ'],
    ['currency', 356],
    ['billingCycle', 'fortnightly'],
    ['billingCycle', ['monthly']],
    ['category', 'games'],
    ['source', 'carrier-pigeon'],
    ['status', 'expired'],
    ['renewalDate', 'next tuesday'],
    ['renewalDate', '2027-02-30'],
    ['renewalDate', '2027-02-29'],
    ['renewalDate', '2027-13-01'],
    ['renewalDate', '2027-01-15T99:00'],
    ['renewalDate', 1800000000000],
    ['renewalDate', new Date('nope')],
    ['isTrial', 'true'],
    ['trialEndsAt', 'soon'],
  ])('rejects %s = %j', (field, value) => {
    expect(fieldsOf(valid({ [field]: value }))).toEqual([field]);
  });

  it('requires trialEndsAt for a trial', () => {
    expect(fieldsOf(valid({ isTrial: true }))).toEqual(['trialEndsAt']);
  });

  it.each([undefined, null, 'text', 7, []])('rejects a body of %j', (body) => {
    expect(fieldsOf(body)).toEqual(['body']);
  });

  it('reports every problem at once', () => {
    expect(fieldsOf({ name: '', amount: -5, currency: 'zz', billingCycle: 'x' })).toEqual([
      'name',
      'amount',
      'currency',
      'billingCycle',
      'renewalDate',
    ]);
  });
});

describe('validateCreateSubscription', () => {
  it('returns null or the first message', () => {
    expect(validateCreateSubscription(valid())).toBeNull();
    expect(validateCreateSubscription(valid({ amount: -1 }))).toBe(
      'Amount must be a non-negative number'
    );
  });
});

describe('createSubscription controller', () => {
  const call = async (body) => {
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
    await createSubscription({ user: { id: 'user_alice' }, body }, res);
    return { status: res.status.mock.calls[0][0], body: res.json.mock.calls[0][0] };
  };

  it('returns 400 with structured errors and never reaches Mongoose', async () => {
    const save = vi.spyOn(Subscription.prototype, 'save');
    const res = await call(valid({ amount: -1 }));
    const message = 'Amount must be a non-negative number';
    expect(res).toEqual({ status: 400, body: { message, errors: [{ field: 'amount', message }] } });
    expect(save).not.toHaveBeenCalled();
  });

  it('saves the normalized values for the signed-in user', async () => {
    vi.spyOn(Subscription.prototype, 'save').mockImplementation(async function save() {
      return this;
    });
    const res = await call(valid({ name: ' Netflix ', currency: 'inr', userId: 'user_bob' }));
    expect(res.status).toBe(201);
    expect(res.body.subscription).toMatchObject({
      name: 'Netflix',
      currency: 'INR',
      userId: 'user_alice',
    });
  });
});
