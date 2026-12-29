import { describe, expect, it } from 'vitest';
import {
  BILLING_PATTERNS,
  TRANSACTION_PATTERNS,
  parseAndGroupByService,
  parseEmail,
  parseEmails,
} from '../src/services/emailParser.js';

describe('emailParser', () => {
  describe('exports', () => {
    it('exposes billing and transaction regex pattern maps', () => {
      expect(BILLING_PATTERNS).toHaveProperty('monthly');
      expect(BILLING_PATTERNS).toHaveProperty('yearly');
      expect(BILLING_PATTERNS).toHaveProperty('weekly');
      expect(TRANSACTION_PATTERNS).toHaveProperty('renewal');
      expect(TRANSACTION_PATTERNS).toHaveProperty('subscription');
    });
  });

  describe('parseEmail - single email extraction', () => {
    it('parses a complete subscription email with vendor, amount, currency, cycle, and signals', () => {
      const result = parseEmail({
        messageId: 'msg-1',
        sender: 'Netflix <info@mailer.netflix.com>',
        subject: 'Your Netflix monthly subscription receipt',
        snippet: 'You were charged $15.99 for your monthly plan.',
        timestamp: '2026-06-15T10:00:00.000Z',
      });

      expect(result.parsed).toBe(true);
      expect(result.messageId).toBe('msg-1');
      expect(result.vendorName).toBe('Netflix');
      expect(result.vendorIcon).toBe('netflix');
      expect(result.confidenceScore).toBe(100);
      expect(result.extractedData.amount).toBe(15.99);
      expect(result.extractedData.currency).toBe('USD');
      expect(result.extractedData.billingCycle).toBe('monthly');
      expect(result.extractedData.transactionTypes).toEqual(
        expect.arrayContaining(['payment', 'invoice', 'subscription'])
      );
      expect(result.extractedData.renewalDate).toEqual(new Date('2026-06-15T10:00:00.000Z'));
    });

    it.each([
      ['Charged $19.99 per month', 19.99, 'USD', 'monthly'],
      ['Total 12.50 USD billed yearly', 12.5, 'USD', 'yearly'],
      ['Paid ₹199 for weekly access', 199, 'INR', 'weekly'],
      ['Renewal of 499 INR each year', 499, 'INR', 'yearly'],
      ['Invoice for Rs. 299 /mo', 299, 'INR', 'monthly'],
      ['Charged €9,99 EUR annual plan', 9.99, 'EUR', 'yearly'],
      ['Billed £14.49 /month', 14.49, 'GBP', 'monthly'],
      ['Amount 25.00 GBP per year', 25, 'GBP', 'yearly'],
      ['Annual charge $1,299.00', 1299, 'USD', 'yearly'],
      ['Yearly fee ₹1,499', 1499, 'INR', 'yearly'],
    ])('extracts amount/currency/cycle from "%s"', (snippet, amount, currency, billingCycle) => {
      const result = parseEmail({
        messageId: 'm-curr',
        sender: 'billing@spotify.com',
        subject: 'Spotify receipt',
        snippet,
      });

      expect(result.extractedData.amount).toBe(amount);
      expect(result.extractedData.currency).toBe(currency);
      expect(result.extractedData.billingCycle).toBe(billingCycle);
    });

    it('keeps USD currency on $9.99 even when another currency word appears elsewhere in text', () => {
      const result = parseEmail({
        messageId: 'm-mixed-curr',
        sender: 'billing@spotify.com',
        subject: 'Your receipt: $9.99',
        snippet: 'Converted from local INR estimate at checkout.',
      });

      expect(result.extractedData.amount).toBe(9.99);
      expect(result.extractedData.currency).toBe('USD');
    });

    it('ignores amounts outside valid range (0 or >= 10000)', () => {
      const zeroResult = parseEmail({
        messageId: 'm-zero',
        sender: 'billing@spotify.com',
        subject: 'Trial',
        snippet: 'Charged $0.00 today',
      });
      const hugeResult = parseEmail({
        messageId: 'm-huge',
        sender: 'billing@spotify.com',
        subject: 'Order',
        snippet: 'Total $12500.00',
      });

      expect(zeroResult.extractedData.amount).toBeNull();
      expect(hugeResult.extractedData.amount).toBeNull();
    });

    it('falls back to email.body when email.snippet is missing', () => {
      const result = parseEmail({
        messageId: 'm-body',
        sender: 'billing@dropbox.com',
        subject: 'Dropbox invoice',
        body: 'Your yearly renewal of $119.88 was paid.',
      });

      expect(result.extractedData.amount).toBe(119.88);
      expect(result.extractedData.billingCycle).toBe('yearly');
      expect(result.extractedData.transactionTypes).toContain('renewal');
    });

    it('defaults unknown transaction types to ["unknown"] and billingCycle to "monthly"', () => {
      const result = parseEmail({
        messageId: 'm-minimal',
        sender: 'hello@linear.app',
        subject: 'Account update',
        snippet: 'Just checking in.',
      });

      expect(result.parsed).toBe(true);
      expect(result.extractedData.billingCycle).toBe('monthly');
      expect(result.extractedData.transactionTypes).toEqual(['unknown']);
      expect(result.extractedData.amount).toBeNull();
      expect(result.extractedData.currency).toBeNull();
    });
  });

  describe('parseEmail - malformed and edge-case inputs', () => {
    it.each([null, undefined, '', 'raw string', 42, true, []])(
      'returns parsed: false safely for non-object email payload (%p)',
      (badEmail) => {
        const result = parseEmail(badEmail);
        expect(result.parsed).toBe(false);
        expect(result.error).toBe('Failed to parse email');
      }
    );

    it('handles empty object and missing/non-string header fields without throwing', () => {
      const emptyResult = parseEmail({});
      expect(emptyResult.parsed).toBe(true);
      expect(emptyResult.vendorName).toBeNull();
      expect(emptyResult.confidenceScore).toBe(0);

      const badFields = parseEmail({
        messageId: { bad: true },
        sender: 12345,
        subject: null,
        snippet: ['not-a-string'],
        timestamp: 'not-a-valid-date',
      });

      expect(badFields.parsed).toBe(true);
      expect(badFields.messageId).toBeUndefined();
      expect(badFields.originalSender).toBe('');
      expect(badFields.originalSubject).toBe('');
      expect(badFields.vendorName).toBeNull();
      expect(badFields.signals).not.toContain('Found date');
      expect(Number.isFinite(badFields.extractedData.renewalDate.getTime())).toBe(true);
    });
  });

  describe('parseEmails - batch parsing', () => {
    it('parses valid and malformed items in a single batch without throwing', () => {
      const results = parseEmails([
        {
          messageId: 'b1',
          sender: 'info@netflix.com',
          subject: 'Netflix monthly receipt',
          snippet: '$15.99 paid',
        },
        null,
        {
          messageId: 'b2',
          sender: 'billing@spotify.com',
          subject: 'Spotify renewal',
          snippet: '$9.99 monthly',
        },
      ]);

      expect(results).toHaveLength(3);
      expect(results[0]).toMatchObject({ parsed: true, vendorName: 'Netflix' });
      expect(results[1]).toMatchObject({ parsed: false });
      expect(results[2]).toMatchObject({ parsed: true, vendorName: 'Spotify' });
    });

    it.each([null, undefined, 'not-an-array', 123, {}])(
      'returns empty array safely when batch input is non-array (%p)',
      (badBatch) => {
        expect(parseEmails(badBatch)).toEqual([]);
      }
    );
  });

  describe('parseAndGroupByService - grouping & filtering', () => {
    it('groups qualifying subscription emails by vendorName and drops low-confidence/unknown emails', () => {
      const grouped = parseAndGroupByService([
        {
          messageId: 'g1',
          sender: 'info@netflix.com',
          subject: 'Netflix monthly invoice',
          snippet: '$15.99 charged',
        },
        {
          messageId: 'g2',
          sender: 'info@netflix.com',
          subject: 'Netflix monthly receipt',
          snippet: '$15.99 charged',
        },
        {
          messageId: 'g3',
          sender: 'noreply@spotify.com',
          subject: 'Spotify renewal',
          snippet: '$9.99 monthly',
        },
        {
          // Extracted unknown vendor only (confidenceScore = 10 < 30) -> filtered out
          messageId: 'g4',
          sender: 'news@randomblog.io',
          subject: 'Weekly newsletter',
          snippet: 'Read our latest post',
        },
        null,
      ]);

      expect(Object.keys(grouped).sort()).toEqual(['Netflix', 'Spotify']);
      expect(grouped.Netflix).toHaveLength(2);
      expect(grouped.Spotify).toHaveLength(1);
    });

    it('handles non-array batch inputs and prototype-like vendor names safely', () => {
      expect(parseAndGroupByService(null)).toEqual({});
      expect(parseAndGroupByService({})).toEqual({});

      expect(() =>
        parseAndGroupByService([
          {
            messageId: 'proto',
            sender: 'toString <billing@gmail.com>',
            subject: 'Monthly subscription invoice',
            snippet: '$10.00 charged monthly',
          },
        ])
      ).not.toThrow();
    });
  });
});
