import { describe, expect, it } from 'vitest';
import {
  BILLING_PATTERNS,
  TRANSACTION_PATTERNS,
  parseAndGroupByService,
  parseEmail,
  parseEmails,
} from '../src/services/emailParser.js';

describe('emailParser', () => {
  describe('parseEmail', () => {
    it.each(['$12.345', 'GBP 1,23,45', '₹1,999.999', '€7..5'])(
      'does not turn malformed price %s into a smaller charge',
      price => {
        expect(parseEmail({ body: price }).extractedData).toMatchObject({
          amount: null, currency: null,
        });
      },
    );

    it('skips a malformed price and keeps the next valid charge with punctuation', () => {
      const result = parseEmail({ body: 'Correction $4.567, charged $12.50. Billed annually.' });
      expect(result.extractedData).toMatchObject({
        amount: 12.5, currency: 'USD', billingCycle: 'yearly',
      });
    });

    it('extracts full subscription metadata from a valid billing email', () => {
      const result = parseEmail({
        messageId: 'msg-101',
        subject: 'Your Netflix monthly subscription renewal',
        sender: 'Netflix <info@mailer.netflix.com>',
        snippet: 'Your card was charged $15.99 for your monthly plan.',
        timestamp: '2026-06-15T10:30:00.000Z',
      });

      expect(result).toMatchObject({
        messageId: 'msg-101',
        parsed: true,
        vendorName: 'Netflix',
        rawVendor: 'Netflix <info@mailer.netflix.com>',
        vendorIcon: 'netflix',
        confidenceScore: 100,
        extractedData: {
          billingCycle: 'monthly',
          amount: 15.99,
          currency: 'USD',
          transactionTypes: ['renewal', 'payment', 'subscription'],
        },
        originalSubject: 'Your Netflix monthly subscription renewal',
        originalSender: 'Netflix <info@mailer.netflix.com>',
      });
      expect(result.extractedData.renewalDate).toEqual(new Date('2026-06-15T10:30:00.000Z'));
    });

    it.each([
      ['Charged $9.99 today', 9.99, 'USD'],
      ['Total paid: $1,299.99 for annual plan', 1299.99, 'USD'],
      ['Amount USD 24.50 billed', 24.5, 'USD'],
      ['Paid 19.00 dollars', 19, 'USD'],
      ['Paid ₹199 for mobile plan', 199, 'INR'],
      ['Annual charge ₹1,499.00 completed', 1499, 'INR'],
      ['Auto-debit Rs. 499 succeeded', 499, 'INR'],
      ['Amount: 649 INR', 649, 'INR'],
      ['Charged €9,99 for Pro', 9.99, 'EUR'],
      ['Invoice total 14.99 EUR', 14.99, 'EUR'],
      ['Payment £7.99 received', 7.99, 'GBP'],
      ['Charged GBP 12.50', 12.5, 'GBP'],
    ])('extracts amount and currency from "%s"', (snippet, amount, currency) => {
      const result = parseEmail({
        messageId: 'cur-1',
        sender: 'billing@spotify.com',
        subject: 'Spotify receipt',
        snippet,
      });

      expect(result.extractedData.amount).toBe(amount);
      expect(result.extractedData.currency).toBe(currency);
    });

    it('matches currency from the matched amount pattern without cross-talk from unrelated text', () => {
      const usdInEurope = parseEmail({
        messageId: 'cur-2',
        sender: 'billing@spotify.com',
        subject: 'Spotify receipt',
        snippet: 'Charged $9.99 on your Europe plan',
      });
      expect(usdInEurope.extractedData).toMatchObject({ amount: 9.99, currency: 'USD' });

      const falsePoundWord = parseEmail({
        messageId: 'cur-3',
        sender: 'billing@spotify.com',
        subject: 'Spotify loyalty update',
        snippet: 'You earned 100 compound reward points',
      });
      expect(falsePoundWord.extractedData.amount).toBeNull();
      expect(falsePoundWord.extractedData.currency).toBeNull();
    });

    it('ignores negative refund amounts while still parsing spaced dash separators', () => {
      const negativeUsd = parseEmail({
        messageId: 'neg-1',
        sender: 'billing@netflix.com',
        subject: 'Refund processed',
        snippet: 'Credit issued: -$15.99',
      });
      expect(negativeUsd.extractedData.amount).toBeNull();

      const negativeSuffix = parseEmail({
        messageId: 'neg-2',
        sender: 'billing@netflix.com',
        subject: 'Adjustment',
        snippet: 'Adjustment -15.99 USD',
      });
      expect(negativeSuffix.extractedData.amount).toBeNull();

      const dashedSubject = parseEmail({
        messageId: 'dash-1',
        sender: 'billing@netflix.com',
        subject: 'Netflix - $15.99/mo receipt',
      });
      expect(dashedSubject.extractedData).toMatchObject({
        amount: 15.99,
        currency: 'USD',
        billingCycle: 'monthly',
      });
    });

    it.each([
      ['Billed every month', 'monthly'],
      ['Rate: $9.99/mo', 'monthly'],
      ['Annual membership renewal', 'yearly'],
      ['$99/yr plan', 'yearly'],
      ['Weekly digest plan billed each week', 'weekly'],
      ['$4/wk subscription', 'weekly'],
    ])('detects billing cycle for "%s"', (snippet, expectedCycle) => {
      const result = parseEmail({
        messageId: 'cyc-1',
        sender: 'billing@notion.so',
        subject: 'Notion billing',
        snippet,
      });
      expect(result.extractedData.billingCycle).toBe(expectedCycle);
    });

    it('does not treat words like "mocha" as "/mo" and falls back to monthly default when absent', () => {
      const result = parseEmail({
        messageId: 'cyc-2',
        sender: 'billing@figma.com',
        subject: 'Figma order',
        snippet: 'Purchased /mocha theme pack',
      });
      expect(result.extractedData.billingCycle).toBe('monthly');
      expect(result.signals).not.toContain('Detected billing cycle: monthly');
    });

    it('uses email.body when snippet is missing', () => {
      const result = parseEmail({
        messageId: 'body-1',
        sender: 'billing@spotify.com',
        subject: 'Spotify receipt',
        body: 'Charged $10.99 per month for Premium.',
      });

      expect(result.parsed).toBe(true);
      expect(result.vendorName).toBe('Spotify');
      expect(result.extractedData).toMatchObject({
        amount: 10.99,
        currency: 'USD',
        billingCycle: 'monthly',
      });
    });

    it('handles missing fields and invalid timestamp without producing Invalid Date', () => {
      const result = parseEmail({
        messageId: 'missing-1',
        timestamp: 'not-a-valid-date',
      });

      expect(result.parsed).toBe(true);
      expect(result.vendorName).toBeNull();
      expect(result.extractedData.amount).toBeNull();
      expect(result.extractedData.transactionTypes).toEqual(['unknown']);
      expect(Number.isFinite(result.extractedData.renewalDate.getTime())).toBe(true);
    });

    it.each([
      [null],
      [undefined],
      ['raw string'],
      [42],
      [true],
      [[]],
    ])('returns parsed: false cleanly for non-object email %j', (badEmail) => {
      const result = parseEmail(badEmail);
      expect(result).toEqual({
        messageId: undefined,
        parsed: false,
        error: 'Failed to parse email',
      });
    });

    it('handles non-string fields and Symbol values on email objects without throwing', () => {
      const sym = Symbol('x');
      const result = parseEmail({
        messageId: 123,
        subject: null,
        sender: sym,
        snippet: { text: '$10' },
        body: ['monthly'],
        timestamp: false,
      });

      expect(result.parsed).toBe(true);
      expect(result.messageId).toBe('123');
      expect(result.vendorName).toBeNull();
      expect(result.extractedData.amount).toBeNull();
    });
  });

  describe('parseEmails', () => {
    it('parses an array of emails including malformed entries without throwing', () => {
      const results = parseEmails([
        {
          messageId: 'm1',
          sender: 'info@netflix.com',
          subject: 'Netflix receipt',
          snippet: '$15.99 monthly',
        },
        null,
        'invalid',
      ]);

      expect(results).toHaveLength(3);
      expect(results[0].parsed).toBe(true);
      expect(results[0].vendorName).toBe('Netflix');
      expect(results[1].parsed).toBe(false);
      expect(results[2].parsed).toBe(false);
    });

    it.each([[undefined], [null], ['emails'], [123], [{}]])(
      'returns an empty array for non-array input %j',
      (badInput) => {
        expect(parseEmails(badInput)).toEqual([]);
      }
    );
  });

  describe('parseAndGroupByService', () => {
    it('groups valid high-confidence emails by vendorName and filters out low-confidence or invalid ones', () => {
      const grouped = parseAndGroupByService([
        {
          messageId: 'n1',
          sender: 'Netflix <info@netflix.com>',
          subject: 'Netflix monthly subscription receipt',
          snippet: 'Charged $15.99 monthly',
        },
        {
          messageId: 'n2',
          sender: 'Netflix <info@netflix.com>',
          subject: 'Netflix monthly invoice',
          snippet: 'Charged $15.99 monthly',
        },
        {
          messageId: 'low',
          sender: 'Unknown <hello@example-random.com>',
          subject: 'Hello there',
          snippet: 'Just checking in',
        },
        null,
      ]);

      expect(Object.keys(grouped)).toEqual(['Netflix']);
      expect(grouped.Netflix).toHaveLength(2);
    });

    it.each([[undefined], [null], ['not-array'], [42], [{}]])(
      'returns an empty object for non-array input %j',
      (badInput) => {
        expect(parseAndGroupByService(badInput)).toEqual({});
      }
    );

    it('guards against Object.prototype key collisions like "toString" or "constructor"', () => {
      expect(() =>
        parseAndGroupByService([
          {
            messageId: 'proto-1',
            sender: 'toString <toString@gmail.com>',
            subject: 'Monthly subscription invoice $20.00',
            snippet: 'Paid $20.00 monthly',
          },
          {
            messageId: 'proto-2',
            sender: 'constructor <constructor@gmail.com>',
            subject: 'Monthly subscription invoice $20.00',
            snippet: 'Paid $20.00 monthly',
          },
        ])
      ).not.toThrow();
    });
  });

  describe('exported patterns', () => {
    it('exposes BILLING_PATTERNS and TRANSACTION_PATTERNS keys', () => {
      expect(Object.keys(BILLING_PATTERNS)).toEqual(['monthly', 'yearly', 'weekly']);
      expect(Object.keys(TRANSACTION_PATTERNS)).toEqual([
        'renewal',
        'payment',
        'invoice',
        'subscription',
        'trial',
        'cancelled',
      ]);
    });
  });
});

const extract = (snippet) =>
  parseEmail({ sender: 'billing@spotify.com', subject: 'Spotify receipt', snippet }).extractedData;

describe('multiple amounts', () => {
  it.each([
    ['You saved $20.00! Total charged: $79.99', 79.99],
    ['Get $5 off. You paid $15.00', 15],
    ['$0.00 today, then $15.99 per month', 15.99],
    ['Plan price $12.00. Total charged: $14.16', 14.16],
  ])('picks the real charge in "%s"', (snippet, amount) => {
    expect(extract(snippet).amount).toBe(amount);
  });

  it('returns no amount when the only figure is a discount', () => {
    expect(extract('You saved $20.00 this year').amount).toBeNull();
  });
});

describe('grouped number formats', () => {
  it.each([
    ['Charged ₹1,49,900', 149900, 'INR'],
    ['Charged €1.299,00', 1299, 'EUR'],
    ['Charged $1,299', 1299, 'USD'],
  ])('reads "%s"', (snippet, amount, currency) => {
    expect(extract(snippet)).toMatchObject({ amount, currency });
  });
});

describe('INR Rs word-boundary guard', () => {
  it.each([
    'Your subscription covers 12 months',
    'Includes 30 days of access for orders 19.99',
    'Valid for 2 years of membership',
  ])('does not misread words ending in "rs" as INR in "%s"', (snippet) => {
    expect(extract(snippet)).toMatchObject({ amount: null, currency: null });
  });

  it.each([
    ['Paid Rs. 499 for Spotify', 499],
    ['Charged Rs 1,299.00 monthly', 1299],
    ['Billing: ₹199/mo', 199],
  ])('still parses valid INR amounts in "%s"', (snippet, amount) => {
    expect(extract(snippet)).toMatchObject({ amount, currency: 'INR' });
  });
});
