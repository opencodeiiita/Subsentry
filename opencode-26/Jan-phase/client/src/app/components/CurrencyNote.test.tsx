import { describe, expect, it } from 'vitest';
import CurrencyNote from './CurrencyNote';

describe('CurrencyNote', () => {
  it('does not crash when the analytics payload omits flaggedItems', () => {
    const analytics = {
      displayCurrency: 'USD',
      isEstimated: false,
      rateTimestamp: '2027-01-02T00:00:00.000Z',
    };
    expect(() => CurrencyNote({ analytics })).not.toThrow();
    expect(CurrencyNote({ analytics })).not.toBeNull();
  });

  it('renders the estimate note when flaggedItems is missing but totals are estimated', () => {
    const analytics = {
      displayCurrency: 'INR',
      isEstimated: true,
      rateTimestamp: '2027-01-02T00:00:00.000Z',
    };
    expect(CurrencyNote({ analytics })).not.toBeNull();
  });

  it('renders when flaggedItems contains an unconverted subscription', () => {
    const analytics = {
      displayCurrency: 'USD',
      isEstimated: false,
      rateTimestamp: '2027-01-02T00:00:00.000Z',
      flaggedItems: [
        { id: '1', name: 'Example', amount: 10, currency: 'XYZ', reason: 'UNSUPPORTED_CURRENCY' },
      ],
    };
    expect(CurrencyNote({ analytics })).not.toBeNull();
  });
});
