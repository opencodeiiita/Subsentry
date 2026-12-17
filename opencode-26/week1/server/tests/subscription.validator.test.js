import { describe, it, expect } from 'vitest';
import { validateCreateSubscription } from '../src/validators/subscription.validator.js';

const good = () => ({ name: ' Netflix ', amount: 499, billingCycle: ' Monthly ', renewalDate: '2027-01-01', currency: ' inr ' });

describe('validateCreateSubscription', () => {
  it('accepts and normalizes valid data', () => {
    const d = good();
    expect(validateCreateSubscription(d)).toBeNull();
    expect(d.name).toBe('Netflix');
    expect(d.billingCycle).toBe('monthly');
    expect(d.currency).toBe('INR');
  });
  it('defaults currency', () => {
    const d = good(); delete d.currency;
    expect(validateCreateSubscription(d)).toBeNull();
    expect(d.currency).toBe('USD');
  });
  it('rejects missing and empty name', () => {
    expect(validateCreateSubscription({})).toContain('Missing');
    const d = good(); d.name = '   ';
    expect(validateCreateSubscription(d)).toContain('name');
  });
  it('rejects bad amount', () => {
    for (const amount of [-1, NaN, Infinity, '499']) {
      const d = good(); d.amount = amount;
      expect(validateCreateSubscription(d)).toContain('Amount');
    }
  });
  it('rejects bad cycle currency date', () => {
    let d = good(); d.billingCycle = 'daily';
    expect(validateCreateSubscription(d)).toContain('billing');
    d = good(); d.currency = 'XYZ';
    expect(validateCreateSubscription(d)).toContain('currency');
    d = good(); d.renewalDate = 'not-date';
    expect(validateCreateSubscription(d)).toContain('renewalDate');
  });
  it('checks trial date', () => {
    const d = good(); d.isTrial = true;
    expect(validateCreateSubscription(d)).toContain('trialEndsAt');
    d.trialEndsAt = 'bad';
    expect(validateCreateSubscription(d)).toContain('trialEndsAt');
  });
});
