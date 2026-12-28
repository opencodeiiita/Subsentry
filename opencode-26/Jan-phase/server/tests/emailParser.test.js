import { describe, expect, it } from 'vitest';
import {
  parseEmail,
  parseEmails,
  parseAndGroupByService,
  BILLING_PATTERNS,
  TRANSACTION_PATTERNS,
} from '../src/services/emailParser.js';

const netflixEmail = (overrides = {}) => ({
  messageId: 'msg-netflix-1',
  sender: 'Netflix <info@mailer.netflix.com>',
  subject: 'Your monthly membership receipt',
  snippet: 'We charged $15.49 for your Premium plan. Automatic renewal, payment received.',
  timestamp: '2026-06-15T10:00:00.000Z',
  ...overrides,
});

describe('parseEmail', () => {
  describe('successful extraction', () => {
    it('parses a normal subscription email into the documented shape', () => {
      const result = parseEmail(netflixEmail());

      expect(result.parsed).toBe(true);
      expect(result.messageId).toBe('msg-netflix-1');
      expect(result.vendorName).toBe('Netflix');
      expect(result.vendorIcon).toBe('netflix');
      expect(result.rawVendor).toBe('Netflix <info@mailer.netflix.com>');
      expect(result.originalSubject).toBe('Your monthly membership receipt');
      expect(result.originalSender).toBe('Netflix <info@mailer.netflix.com>');
      expect(result.emailTimestamp).toBe('2026-06-15T10:00:00.000Z');
      expect(typeof result.confidenceScore).toBe('number');
      expect(Array.isArray(result.signals)).toBe(true);
    });

    it('extracts amount, currency, billing cycle and transaction types', () => {
      const result = parseEmail(netflixEmail());
      const data = result.extractedData;

      expect(data.amount).toBe(15.49);
      expect(data.currency).toBe('USD');
      expect(data.billingCycle).toBe('monthly');
      expect(Array.isArray(data.transactionTypes)).toBe(true);
      expect(data.transactionTypes).toContain('renewal');
      expect(data.transactionTypes).toContain('payment');
      expect(data.renewalDate).toBeInstanceOf(Date);
    });

    it('reads the body when a preview is missing', () => {
      const email = netflixEmail({ subject: 'Netflix receipt', snippet: ' ', body: 'Paid 29 EUR per year' });
      const result = parseEmail(email);
      expect(result.extractedData).toMatchObject({ amount: 29, currency: 'EUR', billingCycle: 'yearly' });
    });

    it('defaults billing cycle to monthly when none is detected', () => {
      const result = parseEmail(netflixEmail({
        snippet: 'We charged $15.49 for your Premium plan. Payment received.',
        subject: 'Your receipt',
      }));
      // No monthly/yearly/weekly keyword, but the parser keeps the legacy default.
      expect(result.extractedData.billingCycle).toBe('monthly');
    });

    it('returns a Date renewalDate from a valid timestamp', () => {
      const result = parseEmail(netflixEmail({ timestamp: '2026-06-15T10:00:00.000Z' }));
      expect(result.extractedData.renewalDate).toBeInstanceOf(Date);
      expect(result.extractedData.renewalDate.toISOString()).toBe('2026-06-15T10:00:00.000Z');
      expect(result.signals).toContain('Found date');
    });

    it('falls back to the current date for a missing timestamp without a date signal', () => {
      const before = Date.now();
      const result = parseEmail(netflixEmail({ timestamp: undefined }));
      const after = Date.now();

      expect(result.extractedData.renewalDate).toBeInstanceOf(Date);
      const time = result.extractedData.renewalDate.getTime();
      expect(time).toBeGreaterThanOrEqual(before);
      expect(time).toBeLessThanOrEqual(after);
      expect(result.signals).not.toContain('Found date');
    });

    it('does not leak an Invalid Date for an unreadable timestamp', () => {
      const result = parseEmail(netflixEmail({ timestamp: 'not-a-real-date' }));
      expect(result.parsed).toBe(true);
      expect(result.extractedData.renewalDate).toBeInstanceOf(Date);
      expect(Number.isNaN(result.extractedData.renewalDate.getTime())).toBe(false);
      expect(result.signals).not.toContain('Found date');
    });
  });

  describe('amount and currency pairing', () => {
    it.each([
      ['$9.99', 9.99, 'USD'],
      ['9.99 USD', 9.99, 'USD'],
      ['9.99 dollars', 9.99, 'USD'],
      ['₹199', 199, 'INR'],
      ['199 INR', 199, 'INR'],
      ['199 rupees', 199, 'INR'],
      ['€49.99', 49.99, 'EUR'],
      ['49.99 EUR', 49.99, 'EUR'],
      ['49.99 euros', 49.99, 'EUR'],
      ['£12.50', 12.5, 'GBP'],
      ['12.50 GBP', 12.5, 'GBP'],
      ['12.50 pounds', 12.5, 'GBP'],
    ])('parses %s as %s %s', (snippet, amount, currency) => {
      const result = parseEmail(netflixEmail({ snippet, subject: 'receipt' }));
      expect(result.extractedData.amount).toBe(amount);
      expect(result.extractedData.currency).toBe(currency);
    });

    it('pairs currency with the pattern that captured the amount, not unrelated currency words', () => {
      // The $ pattern captures 9.99 -> USD. The trailing "INR" word must not
      // re-label the captured USD amount as INR (the pre-fix code re-scanned the
      // whole text and let later tokens override the pattern currency).
      const usdWithInrWord = parseEmail(netflixEmail({ snippet: 'Charged $9.99; invoice mentions INR conversion rates', subject: 'payment' }));
      expect(usdWithInrWord.extractedData.amount).toBe(9.99);
      expect(usdWithInrWord.extractedData.currency).toBe('USD');

      // A rupee amount captured by the INR code pattern stays INR even when the
      // email also contains a dollar sign used only as a symbolic reference
      // with no parseable amount after it.
      const inrWithDollarWord = parseEmail(netflixEmail({ snippet: 'Charged 199 INR (approx $ conversion)', subject: 'payment' }));
      expect(inrWithDollarWord.extractedData.amount).toBe(199);
      expect(inrWithDollarWord.extractedData.currency).toBe('INR');
    });

    it('uses the first price in the message', () => {
      const result = parseEmail(netflixEmail({ snippet: 'Charged 199 INR (about $2.30)', subject: 'payment' }));
      expect(result.extractedData).toMatchObject({ amount: 199, currency: 'INR' });
    });

    it('returns null amount/currency when no money pattern matches', () => {
      const result = parseEmail(netflixEmail({ snippet: 'Hello, just a note with no charge.', subject: 'update' }));
      expect(result.extractedData.amount).toBeNull();
      expect(result.extractedData.currency).toBeNull();
    });

    it('ignores amounts outside the accepted range', () => {
      const tooLarge = parseEmail(netflixEmail({ snippet: '$9999999.99', subject: 'receipt' }));
      expect(tooLarge.extractedData.amount).toBeNull();

      const zero = parseEmail(netflixEmail({ snippet: '$0.00', subject: 'receipt' }));
      expect(zero.extractedData.amount).toBeNull();
    });

    it('handles comma decimal and thousands formatting', () => {
      const decimal = parseEmail(netflixEmail({ snippet: '€9,99 paid', subject: 'receipt' }));
      expect(decimal.extractedData.amount).toBe(9.99);

      const thousands = parseEmail(netflixEmail({ snippet: '$1,299.00 total', subject: 'receipt' }));
      expect(thousands.extractedData.amount).toBe(1299);
    });
  });

  describe('billing cycles and transaction types', () => {
    it.each([
      ['monthly subscription', 'monthly'],
      ['$9.99 per month', 'monthly'],
      ['$9.99/month', 'monthly'],
      ['$9.99/mo', 'monthly'],
      ['yearly renewal', 'yearly'],
      ['$99 per year', 'yearly'],
      ['annual membership', 'yearly'],
      ['$99/yr', 'yearly'],
      ['weekly charge', 'weekly'],
      ['$3 each week', 'weekly'],
    ])('detects cycle from "%s" -> %s', (text, cycle) => {
      const result = parseEmail(netflixEmail({ snippet: text, subject: 'receipt' }));
      expect(result.extractedData.billingCycle).toBe(cycle);
    });

    it('exposes the compiled pattern tables', () => {
      expect(BILLING_PATTERNS).toBeDefined();
      expect(TRANSACTION_PATTERNS).toBeDefined();
      expect(BILLING_PATTERNS.monthly).toBeInstanceOf(RegExp);
      expect(TRANSACTION_PATTERNS.renewal).toBeInstanceOf(RegExp);
    });

    it('detects multiple transaction types and defaults to unknown', () => {
      const withTypes = parseEmail(netflixEmail({
        snippet: 'Your renewal payment and invoice receipt for the subscription',
        subject: 'billing',
      }));
      expect(withTypes.extractedData.transactionTypes).toContain('renewal');
      expect(withTypes.extractedData.transactionTypes).toContain('payment');
      expect(withTypes.extractedData.transactionTypes).toContain('invoice');

      const noTypes = parseEmail(netflixEmail({
        snippet: 'just a friendly update with no money movement words in it',
        subject: 'hello there friend',
      }));
      expect(noTypes.extractedData.transactionTypes).toEqual(['unknown']);
    });
  });

  describe('vendor resolution behavior', () => {
    it('resolves a known vendor from a display-name address', () => {
      const result = parseEmail(netflixEmail({ sender: 'Netflix, Inc. <info@mailer.netflix.com>' }));
      expect(result.vendorName).toBe('Netflix');
      expect(result.vendorIcon).toBe('netflix');
    });

    it('falls back to extraction for an unknown vendor', () => {
      const result = parseEmail(netflixEmail({
        sender: 'newsletter@techweekly.com',
        subject: 'Weekly digest',
        snippet: 'Top tech news this week, no charges mentioned anywhere.',
      }));
      expect(result.vendorName).toBe('Techweekly');
      expect(result.vendorIcon).toBe('default');
    });

    it('sets vendorName null when no vendor can be derived', () => {
      const result = parseEmail(netflixEmail({ sender: '', subject: '', snippet: '' }));
      expect(result.parsed).toBe(true);
      expect(result.vendorName).toBeNull();
      expect(result.vendorIcon).toBe('default');
    });
  });

  describe('whitespace, encoding and text normalization', () => {
    it('matches despite surrounding whitespace and preserves original field values', () => {
      // The parser sanitizes non-strings but intentionally preserves the original
      // subject/sender verbatim (trimming for matching happens in the resolver).
      const result = parseEmail(netflixEmail({
        sender: '   Netflix <info@netflix.com>   ',
        subject: '   Your receipt   ',
        snippet: '   $15.49 monthly renewal   ',
      }));
      expect(result.parsed).toBe(true);
      expect(result.vendorName).toBe('Netflix');
      expect(result.originalSubject).toBe('   Your receipt   ');
      expect(result.originalSender).toBe('   Netflix <info@netflix.com>   ');
      expect(result.extractedData.amount).toBe(15.49);
      expect(result.extractedData.currency).toBe('USD');
    });

    it('handles unicode and accented text without throwing', () => {
      // Euro amount is written with the code after the number ("15,49 EUR"),
      // which the EUR code pattern captures; accented surrounding text is ignored.
      const result = parseEmail(netflixEmail({
        subject: 'Réception de votre abonnement Netflix',
        snippet: 'Votre paiement de 15,49 EUR a été accepté. Renouvellement mensuel.',
        sender: 'Netflix <info@netflix.com>',
      }));
      expect(result.parsed).toBe(true);
      expect(result.vendorName).toBe('Netflix');
      expect(result.extractedData.amount).toBe(15.49);
      expect(result.extractedData.currency).toBe('EUR');
    });

    it('treats non-string subject/sender/snippet as empty strings', () => {
      const result = parseEmail({
        messageId: 'weird-1',
        sender: 12345,
        subject: { nested: true },
        snippet: ['not', 'a', 'string'],
        timestamp: null,
      });
      expect(result.parsed).toBe(true);
      expect(result.originalSubject).toBe('');
      expect(result.originalSender).toBe('');
      expect(result.vendorName).toBeNull();
      expect(result.extractedData.transactionTypes).toEqual(['unknown']);
      expect(result.extractedData.amount).toBeNull();
    });

    it('preserves the messageId even when it is a number', () => {
      const result = parseEmail(netflixEmail({ messageId: 4242 }));
      expect(result.messageId).toBe(4242);
    });
  });

  describe('malformed input and failure contract', () => {
    it.each([
      ['null', null],
      ['undefined', undefined],
      ['an array', []],
      ['a string', 'not-an-email'],
      ['a number', 42],
      ['a boolean', true],
    ])('returns the parsed:false failure shape for %s', (_label, input) => {
      const result = parseEmail(input);
      expect(result.parsed).toBe(false);
      expect(result.error).toBe('Failed to parse email');
      expect(result).toHaveProperty('messageId');
    });

    it('does not throw on a frozen or null-prototype object', () => {
      expect(() => parseEmail(Object.freeze({ sender: 'Netflix', subject: 'receipt' }))).not.toThrow();
      expect(() => parseEmail(Object.create(null))).not.toThrow();
    });

    it('still returns parsed:false (not throw) when an unexpected error occurs deep in parsing', () => {
      // A getter that throws should be caught by the try/catch and return the failure shape.
      const bad = {};
      Object.defineProperty(bad, 'subject', { get() { throw new Error('boom'); }, enumerable: true });
      const result = parseEmail(bad);
      expect(result.parsed).toBe(false);
      expect(result.error).toBe('Failed to parse email');
    });
  });
});

describe('parseEmails', () => {
  it('parses a normal batch in order', () => {
    const emails = [
      netflixEmail({ messageId: 'a' }),
      netflixEmail({ messageId: 'b', sender: 'Spotify <no-reply@spotify.com>', subject: 'Spotify receipt', snippet: '$9.99 monthly renewal' }),
    ];
    const results = parseEmails(emails);
    expect(results).toHaveLength(2);
    expect(results[0].messageId).toBe('a');
    expect(results[1].messageId).toBe('b');
    expect(results.every((r) => r.parsed === true)).toBe(true);
  });

  it('keeps one result per present array element, including malformed entries', () => {
    const results = parseEmails([
      null,
      netflixEmail({ messageId: 'good' }),
      42,
      'junk-string',
      undefined,
    ]);

    expect(results).toHaveLength(5);
    expect(results[0].parsed).toBe(false); // null
    expect(results[1].parsed).toBe(true);  // valid email
    expect(results[1].messageId).toBe('good');
    expect(results[2].parsed).toBe(false); // number
    expect(results[3].parsed).toBe(false); // string
    expect(results[4].parsed).toBe(false); // undefined
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['an object', {}],
    ['a string', 'netflix'],
    ['a number', 42],
    ['a boolean', true],
  ])('treats a non-array batch (%s) as an empty list', (_label, batch) => {
    expect(parseEmails(batch)).toEqual([]);
  });

  it('defaults to an empty array with no arguments', () => {
    expect(parseEmails()).toEqual([]);
  });

  it('returns an empty array for an empty input array', () => {
    expect(parseEmails([])).toEqual([]);
  });
});

describe('parseAndGroupByService', () => {
  it('groups parsed emails by vendor name for high-confidence matches', () => {
    const grouped = parseAndGroupByService([
      netflixEmail({ messageId: 'n1' }),
      netflixEmail({ messageId: 'n2', subject: 'Another Netflix receipt', snippet: '$12.99 monthly renewal payment' }),
      {
        messageId: 's1',
        sender: 'Spotify <no-reply@spotify.com>',
        subject: 'Spotify Premium receipt',
        snippet: '$9.99 monthly renewal payment',
        timestamp: '2026-06-15T10:00:00.000Z',
      },
    ]);

    expect(Object.keys(grouped).sort()).toEqual(['Netflix', 'Spotify']);
    expect(grouped.Netflix).toHaveLength(2);
    expect(grouped.Spotify).toHaveLength(1);
    expect(grouped.Netflix[0].vendorName).toBe('Netflix');
  });

  it('skips low-confidence and unknown-vendor emails', () => {
    const grouped = parseAndGroupByService([
      netflixEmail({ messageId: 'strong' }),
      {
        // Unknown newsletter with no amount/cycle/vendor signal -> low score, no vendor.
        messageId: 'weak',
        sender: 'newsletter@randomdomainxyz.com',
        subject: 'Weekly digest',
        snippet: 'Top tech news and random articles with no transaction details.',
      },
    ]);

    expect(Object.keys(grouped)).toEqual(['Netflix']);
    expect(grouped.Netflix).toHaveLength(1);
  });

  it('does not throw on a mixed batch with null, primitives and malformed entries', () => {
    expect(() => parseAndGroupByService([
      null,
      42,
      'junk',
      undefined,
      netflixEmail({ messageId: 'ok' }),
    ])).not.toThrow();

    const grouped = parseAndGroupByService([
      null,
      42,
      netflixEmail({ messageId: 'ok' }),
    ]);
    expect(grouped.Netflix).toHaveLength(1);
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['an object', {}],
    ['a string', 'netflix'],
    ['a number', 42],
  ])('returns an empty object for a non-array batch (%s)', (_label, batch) => {
    const grouped = parseAndGroupByService(batch);
    expect(grouped).toEqual({});
    expect(Object.keys(grouped)).toHaveLength(0);
  });

  it('returns an empty object for no arguments', () => {
    expect(parseAndGroupByService()).toEqual({});
  });

  it('returns a normal object keyed by vendor name (not a null prototype leak)', () => {
    const grouped = parseAndGroupByService([netflixEmail()]);
    expect(grouped).toHaveProperty('Netflix');
    // Normal string keys behave like a plain object for callers using Object.keys / dot access.
    expect(grouped.Netflix).toBeDefined();
  });

  it('never groups under Object.prototype keys (safe grouping)', () => {
    // A vendor name that collides with a prototype member must not pollute or throw.
    const emails = [netflixEmail({ messageId: 'proto', sender: 'constructor <a@b.com>', subject: 'receipt', snippet: '$10 monthly renewal payment' })];
    expect(() => parseAndGroupByService(emails)).not.toThrow();
  });
});
