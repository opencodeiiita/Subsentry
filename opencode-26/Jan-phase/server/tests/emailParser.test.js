import { describe, expect, it } from 'vitest';
import {
  parseAndGroupByService,
  parseEmail,
  parseEmails,
} from '../src/services/emailParser.js';

describe('emailParser', () => {
  describe('parseEmail', () => {
    it('parses a standard subscription renewal email with USD amount and monthly cycle', () => {
      const result = parseEmail({
        messageId: 'msg-1',
        sender: 'Netflix <info@mailer.netflix.com>',
        subject: 'Your Netflix monthly subscription renewal receipt',
        snippet: 'You were charged $15.99 for your monthly plan.',
        timestamp: '2026-12-20T10:00:00.000Z',
      });

      expect(result.parsed).toBe(true);
      expect(result.messageId).toBe('msg-1');
      expect(result.vendorName).toBe('Netflix');
      expect(result.vendorIcon).toBe('netflix');
      expect(result.extractedData.amount).toBe(15.99);
      expect(result.extractedData.currency).toBe('USD');
      expect(result.extractedData.billingCycle).toBe('monthly');
      expect(result.extractedData.transactionTypes).toEqual(
        expect.arrayContaining(['renewal', 'payment', 'invoice', 'subscription']),
      );
      expect(result.extractedData.renewalDate).toEqual(new Date('2026-12-20T10:00:00.000Z'));
      expect(result.confidenceScore).toBeGreaterThanOrEqual(50);
    });

    it('extracts yearly and weekly billing cycles and multi-currency amounts (INR, EUR, GBP)', () => {
      const inrEmail = parseEmail({
        messageId: 'msg-inr',
        sender: 'billing@spotify.com',
        subject: 'Annual Spotify subscription paid',
        snippet: 'Total paid: ₹1,189.00 per year.',
      });
      expect(inrEmail.extractedData.amount).toBe(1189);
      expect(inrEmail.extractedData.currency).toBe('INR');
      expect(inrEmail.extractedData.billingCycle).toBe('yearly');

      const eurEmail = parseEmail({
        messageId: 'msg-eur',
        sender: 'billing@notion.so',
        subject: 'Weekly invoice',
        snippet: 'Amount charged: €9,99 each week.',
      });
      expect(eurEmail.extractedData.amount).toBe(9.99);
      expect(eurEmail.extractedData.currency).toBe('EUR');
      expect(eurEmail.extractedData.billingCycle).toBe('weekly');

      const gbpEmail = parseEmail({
        messageId: 'msg-gbp',
        sender: 'billing@github.com',
        subject: 'GitHub Pro receipt',
        snippet: 'Payment of 4.00 GBP received.',
      });
      expect(gbpEmail.extractedData.amount).toBe(4);
      expect(gbpEmail.extractedData.currency).toBe('GBP');
    });

    it('falls back to body when snippet is missing', () => {
      const result = parseEmail({
        messageId: 'msg-body',
        sender: 'billing@vercel.com',
        subject: 'Vercel Pro invoice',
        body: 'Your monthly payment of $20.00 succeeded.',
      });

      expect(result.parsed).toBe(true);
      expect(result.vendorName).toBe('Vercel');
      expect(result.extractedData.amount).toBe(20);
      expect(result.extractedData.currency).toBe('USD');
      expect(result.extractedData.billingCycle).toBe('monthly');
    });

    it('handles malformed, null, undefined, and non-string email inputs safely without throwing', () => {
      expect(parseEmail(null)).toEqual({
        messageId: undefined,
        parsed: false,
        error: 'Invalid email payload',
      });
      expect(parseEmail(undefined)).toEqual({
        messageId: undefined,
        parsed: false,
        error: 'Invalid email payload',
      });
      expect(parseEmail('not-an-object').parsed).toBe(false);
      expect(parseEmail(['bad']).parsed).toBe(false);

      const partial = parseEmail({
        messageId: 'msg-malformed',
        sender: 42,
        subject: null,
        snippet: { nested: true },
        timestamp: 'not-a-valid-date',
      });

      expect(partial.parsed).toBe(true);
      expect(partial.vendorName).toBeNull();
      expect(partial.extractedData.amount).toBeNull();
      expect(partial.extractedData.currency).toBeNull();
      expect(partial.extractedData.transactionTypes).toEqual(['unknown']);
      expect(Number.isNaN(partial.extractedData.renewalDate.getTime())).toBe(false);
    });
  });

  describe('parseEmails', () => {
    it('parses arrays including mixed valid and malformed items', () => {
      const results = parseEmails([
        {
          messageId: 'm1',
          sender: 'billing@netflix.com',
          subject: 'Netflix payment receipt',
          snippet: 'Paid $15.99 monthly',
        },
        null,
        { messageId: 'm2' },
      ]);

      expect(results).toHaveLength(3);
      expect(results[0].parsed).toBe(true);
      expect(results[0].vendorName).toBe('Netflix');
      expect(results[1].parsed).toBe(false);
      expect(results[2].parsed).toBe(true);
    });

    it('returns an empty array for non-array inputs without throwing', () => {
      expect(parseEmails()).toEqual([]);
      expect(parseEmails(null)).toEqual([]);
      expect(parseEmails('invalid')).toEqual([]);
      expect(parseEmails(123)).toEqual([]);
      expect(parseEmails({ subject: 'test' })).toEqual([]);
    });
  });

  describe('parseAndGroupByService', () => {
    it('groups qualifying parsed emails by vendorName and ignores failed or low-confidence emails', () => {
      const grouped = parseAndGroupByService([
        {
          messageId: 'n1',
          sender: 'info@mailer.netflix.com',
          subject: 'Netflix monthly renewal receipt',
          snippet: 'Charged $15.99 monthly subscription',
        },
        {
          messageId: 'n2',
          sender: 'info@mailer.netflix.com',
          subject: 'Netflix payment confirmation',
          snippet: 'Paid $15.99 for your monthly plan',
        },
        {
          messageId: 's1',
          sender: 'no-reply@spotify.com',
          subject: 'Spotify Premium invoice',
          snippet: 'Your monthly subscription payment of $10.99 was processed',
        },
        null,
        {
          messageId: 'noise',
          sender: 'friend@gmail.com',
          subject: 'Lunch tomorrow?',
          snippet: 'Let me know if you are free.',
        },
      ]);

      expect(Object.keys(grouped).sort()).toEqual(['Netflix', 'Spotify']);
      expect(grouped.Netflix).toHaveLength(2);
      expect(grouped.Spotify).toHaveLength(1);
    });

    it('returns an empty object for non-array inputs without throwing', () => {
      expect(parseAndGroupByService()).toEqual({});
      expect(parseAndGroupByService(null)).toEqual({});
      expect(parseAndGroupByService('not-an-array')).toEqual({});
      expect(parseAndGroupByService(42)).toEqual({});
    });
  });
});
