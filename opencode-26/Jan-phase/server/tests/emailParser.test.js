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

    it('skips an out-of-range amount and still extracts a later valid amount in the same currency', () => {
      const result = parseEmail({
        messageId: 'range-1',
        sender: 'billing@netflix.com',
        subject: 'Netflix billing notice',
        snippet: 'Account spending limit $2,000,000. Monthly charge $15.99.',
      });
      expect(result.extractedData).toMatchObject({
        amount: 15.99,
        currency: 'USD',
        billingCycle: 'monthly',
      });
    });

    it.each([
      ['Your account has 2 orders 500 points awarded'],
      ['Active users 120 this cycle'],
      ['Support hours 24 available'],
      ['Save dollars 20 off your next renewal'],
    ])('does not treat words ending in "rs" as INR in "%s"', (snippet) => {
      const result = parseEmail({
        messageId: 'rs-false-1',
        sender: 'billing@example.com',
        subject: 'Account summary',
        snippet,
      });
      expect(result.extractedData.amount).toBeNull();
      expect(result.extractedData.currency).toBeNull();
    });

    it.each([
      ['Charged C$15.99 for Pro'],
      ['Total CA$19.99 billed'],
      ['Renewal A$12.00 processed'],
      ['Charged AU$12.00 today'],
      ['Payment NZ$9.99 received'],
      ['Total S$14.50 monthly'],
      ['Charged HK$78.00 monthly'],
      ['Bonus PLUS$10 credit'],
    ])('does not misclassify non-USD dollar prefix or word-embedded US$ in "%s"', (snippet) => {
      const result = parseEmail({
        messageId: 'usd-prefix-1',
        sender: 'billing@example.com',
        subject: 'Billing update',
        snippet,
      });
      expect(result.extractedData.amount).toBeNull();
      expect(result.extractedData.currency).toBeNull();
    });

    it('still parses USD amount after words ending in "s" when separated by whitespace', () => {
      const result = parseEmail({
        messageId: 'usd-space-1',
        sender: 'noreply@tm.openai.com',
        subject: 'ChatGPT Plus $20/mo receipt',
      });
      expect(result.extractedData).toMatchObject({
        amount: 20,
        currency: 'USD',
        billingCycle: 'monthly',
      });
    });

    it.each([
      ['Refund processed: \u2212$15.99'],
      ['Credit adjustment \u221215.99 USD'],
      ['Reversal: \u2212\u20B9499'],
    ])('ignores Unicode minus negative amounts in "%s"', (snippet) => {
      const result = parseEmail({
        messageId: 'uminus-1',
        sender: 'billing@netflix.com',
        subject: 'Account credit',
        snippet,
      });
      expect(result.extractedData.amount).toBeNull();
      expect(result.extractedData.currency).toBeNull();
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

    it.each([
      ['Super month sale ends soon'],
      ['Helper week recap'],
      ['Developer year conference pass'],
    ])('does not match billing cycle keywords embedded inside words for "%s"', (snippet) => {
      const result = parseEmail({
        messageId: 'cyc-word-1',
        sender: 'billing@figma.com',
        subject: 'Figma update',
        snippet,
      });
      expect(result.signals.some((signal) => signal.startsWith('Detected billing cycle:'))).toBe(false);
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

    it('guards against Object.prototype key collisions like "toString", "constructor", "valueOf", or "hasOwnProperty"', () => {
      const grouped = parseAndGroupByService([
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
        {
          messageId: 'proto-3',
          sender: 'valueOf <valueOf@gmail.com>',
          subject: 'Monthly subscription invoice $20.00',
          snippet: 'Paid $20.00 monthly',
        },
        {
          messageId: 'proto-4',
          sender: 'hasOwnProperty <hasOwnProperty@gmail.com>',
          subject: 'Monthly subscription invoice $20.00',
          snippet: 'Paid $20.00 monthly',
        },
      ]);

      expect(Object.prototype.hasOwnProperty.call(grouped, 'toString')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(grouped, 'constructor')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(grouped, 'valueOf')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(grouped, 'hasOwnProperty')).toBe(false);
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
