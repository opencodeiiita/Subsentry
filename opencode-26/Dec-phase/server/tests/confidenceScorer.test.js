import { describe, expect, it } from 'vitest';
import { calculateConfidence } from '../src/services/confidenceScorer.js';
import { parseEmail } from '../src/services/emailParser.js';

const EMPTY = { score: 0, signals: [] };
const NEGATIVE_SIGNAL = 'Subject contains non-subscription keywords';

const vendor = (method, confidence, name = 'Netflix') => ({ name, method, confidence });

const fullMatch = (overrides = {}) => ({
  vendorMatch: vendor('REGEX_MATCH', 1),
  amount: 15.99,
  billingCycle: 'monthly',
  transactionTypes: ['subscription', 'payment'],
  renewalDate: new Date('2026-06-15'),
  originalSubject: 'Your Netflix subscription receipt',
  ...overrides,
});

describe('calculateConfidence', () => {
  describe('vendor match', () => {
    it('gives an exact match 40 points', () => {
      expect(calculateConfidence({ vendorMatch: vendor('REGEX_MATCH', 1) })).toEqual({
        score: 40,
        signals: ['Exact vendor match: Netflix'],
      });
    });

    it.each([
      [0, 20, '0%'],
      [0.75, 35, '75%'],
      [1, 40, '100%'],
    ])('scales a fuzzy match with similarity %s to %i points', (confidence, score, percent) => {
      expect(calculateConfidence({ vendorMatch: vendor('FUZZY_MATCH', confidence) })).toEqual({
        score,
        signals: [`Fuzzy vendor match: Netflix (${percent})`],
      });
    });

    it('gives a fallback extraction 10 points', () => {
      expect(calculateConfidence({ vendorMatch: vendor('EXTRACTION', 0.3, 'Acme') })).toEqual({
        score: 10,
        signals: ['Extracted potential vendor: Acme'],
      });
    });
  });

  describe('financial and metadata signals', () => {
    it.each(['monthly', 'yearly', 'weekly', 'custom'])('accepts the supported billing cycle "%s"', (billingCycle) => {
      expect(calculateConfidence({ billingCycle }).score).toBe(15);
    });

    it.each([
      ['amount', { amount: 9.99 }, 25, 'Found transaction amount'],
      ['billing cycle', { billingCycle: 'yearly' }, 15, 'Detected billing cycle: yearly'],
      ['renewal date', { renewalDate: new Date('2026-06-15') }, 10, 'Found date'],
      ['date string', { renewalDate: '2026-06-15' }, 10, 'Found date'],
    ])('scores %s on its own', (_label, input, score, signal) => {
      expect(calculateConfidence(input)).toEqual({ score, signals: [signal] });
    });

    it.each(['subscription', 'renewal', 'invoice', 'receipt'])('counts "%s" as a strong keyword', (type) => {
      expect(calculateConfidence({ transactionTypes: ['payment', type] })).toEqual({
        score: 10,
        signals: [`Found transaction keywords: payment, ${type}`],
      });
    });

    it.each([[[]], [['unknown']], [['payment', 'trial']]])('ignores weak keywords %j', (transactionTypes) => {
      expect(calculateConfidence({ transactionTypes })).toEqual(EMPTY);
    });
  });

  describe('negative subjects', () => {
    it.each(['Verify your email', 'Your CODE is 1234', 'New login', 'Security alert', 'Weekly digest', 'Our newsletter'])(
      'takes 20 points off for "%s"',
      (originalSubject) => {
        const result = calculateConfidence({ vendorMatch: vendor('REGEX_MATCH', 1), originalSubject });
        expect(result.score).toBe(20);
        expect(result.signals).toContain(NEGATIVE_SIGNAL);
      }
    );

    it('applies the penalty once when several keywords match', () => {
      const result = calculateConfidence(fullMatch({ originalSubject: 'Login alert: verify your code' }));
      expect(result.score).toBe(80);
      expect(result.signals.filter((signal) => signal === NEGATIVE_SIGNAL)).toHaveLength(1);
    });
  });

  describe('score limits', () => {
    it('reaches exactly 100 when every signal is present', () => {
      const result = calculateConfidence(fullMatch());
      expect(result.score).toBe(100);
      expect(result.signals).toHaveLength(5);
    });

    it('never drops below 0', () => {
      expect(calculateConfidence({ originalSubject: 'Login alert' })).toEqual({ score: 0, signals: [NEGATIVE_SIGNAL] });
    });

    it('returns a whole number', () => {
      expect(calculateConfidence({ vendorMatch: vendor('FUZZY_MATCH', 0.777) }).score).toBe(36);
    });
  });

  describe('malformed input', () => {
    it.each([[undefined], [null], [{}], [[]], ['text'], [42]])('returns an empty result for %j', (input) => {
      expect(calculateConfidence(input)).toEqual(EMPTY);
    });

    it.each([[NaN], [Infinity], [-Infinity], [0], [-9.99], ['9.99'], [null], [{}]])('ignores amount %s', (amount) => {
      expect(calculateConfidence({ amount })).toEqual(EMPTY);
    });

    it.each([['subscription'], [{ length: 1 }], [7], [null]])('ignores non-array transaction types %j', (transactionTypes) => {
      expect(calculateConfidence({ transactionTypes })).toEqual(EMPTY);
    });

    it.each([[undefined], [null], [NaN], [Infinity], ['0.9']])('treats fuzzy similarity %s as 0', (confidence) => {
      expect(calculateConfidence({ vendorMatch: vendor('FUZZY_MATCH', confidence) })).toEqual({
        score: 20,
        signals: ['Fuzzy vendor match: Netflix (0%)'],
      });
    });

    it.each([
      [5, 40],
      [-5, 20],
    ])('keeps fuzzy similarity %s within 0 to 1', (confidence, score) => {
      expect(calculateConfidence({ vendorMatch: vendor('FUZZY_MATCH', confidence) }).score).toBe(score);
    });

    it('ignores a vendor without a name', () => {
      expect(calculateConfidence({ vendorMatch: { method: 'REGEX_MATCH', confidence: 1 } })).toEqual(EMPTY);
    });

    it.each([[{}], [['Netflix']], [42], [true], ['   ']])('ignores vendor name %j that is not text', (name) => {
      expect(calculateConfidence({ vendorMatch: vendor('REGEX_MATCH', 1, name) })).toEqual(EMPTY);
    });

    it.each([['banana'], ['Monthly'], [{}], [['monthly']], [true], [12]])('ignores unknown billing cycle %j', (billingCycle) => {
      expect(calculateConfidence({ billingCycle })).toEqual(EMPTY);
    });

    it('leaves non-text entries out of the keyword signal', () => {
      expect(calculateConfidence({ transactionTypes: [null, 'invoice', 7, {}, '', 'payment'] })).toEqual({
        score: 10,
        signals: ['Found transaction keywords: invoice, payment'],
      });
    });

    it.each([
      ['true', true],
      ['an empty array', []],
      ['an array with a year', [2026]],
      ['an object', {}],
      ['0', 0],
      ['NaN', NaN],
      ['Infinity', Infinity],
    ])('does not read %s as a date', (_label, renewalDate) => {
      expect(calculateConfidence({ renewalDate })).toEqual(EMPTY);
    });

    it.each([
      ['a symbol', Symbol('x')],
      ['a bigint', 10n],
      ['an object without a prototype', Object.create(null)],
      ['a function', () => 'monthly'],
    ])('does not throw with %s in every field', (_label, value) => {
      const input = {
        vendorMatch: { name: value, method: value, confidence: value },
        amount: value,
        billingCycle: value,
        transactionTypes: [value],
        renewalDate: value,
        originalSubject: value,
      };
      expect(calculateConfidence(input)).toEqual(EMPTY);
    });

    it.each([[new Date('nope')], ['not a date']])('ignores invalid date %s', (renewalDate) => {
      expect(calculateConfidence({ renewalDate })).toEqual(EMPTY);
    });

    it.each([[42], [{}], [['login']]])('ignores non-string subject %j', (originalSubject) => {
      expect(calculateConfidence({ originalSubject })).toEqual(EMPTY);
    });

    it('does not count an unreadable email timestamp as a date', () => {
      const email = { messageId: 'm1', sender: 'Netflix <info@netflix.com>', subject: 'Netflix subscription $15.99 monthly' };
      const valid = parseEmail({ ...email, timestamp: '2026-06-15T00:00:00.000Z' });
      const invalid = parseEmail({ ...email, timestamp: 'garbage' });
      expect(valid.signals).toContain('Found date');
      expect(invalid.signals).not.toContain('Found date');
      expect(valid.confidenceScore - invalid.confidenceScore).toBe(10);
    });

    it.each([['   '], [123], [{}], [[]], [true]])('ignores blank or non-string vendor name %j', (name) => {
      expect(calculateConfidence({ vendorMatch: { name, method: 'REGEX_MATCH', confidence: 1 } })).toEqual(EMPTY);
    });

    it('trims whitespace around vendor name in signal output', () => {
      expect(calculateConfidence({ vendorMatch: vendor('REGEX_MATCH', 1, '  Netflix  ') })).toEqual({
        score: 40,
        signals: ['Exact vendor match: Netflix'],
      });
    });

    it.each([['   '], [true], [42], [{}], [[]]])('ignores blank or non-string billing cycle %j', (billingCycle) => {
      expect(calculateConfidence({ billingCycle })).toEqual(EMPTY);
    });

    it.each([[true], [false], [''], ['   '], [NaN], [Infinity], [-Infinity], [{}], [[]]])(
      'ignores non-date or invalid renewalDate %j',
      (renewalDate) => {
        expect(calculateConfidence({ renewalDate })).toEqual(EMPTY);
      }
    );

    it('matches strong transaction keywords case-insensitively and strips invalid entries from signals', () => {
      expect(calculateConfidence({ transactionTypes: ['Invoice', null, '   ', 42, 'payment'] })).toEqual({
        score: 10,
        signals: ['Found transaction keywords: Invoice, payment'],
      });
    });
  });
});

describe('subject keyword boundaries', () => {
  it.each([
    'Your LeetCode subscription receipt',
    'Your Codecademy monthly invoice',
    'Your Codeforces subscription renewal',
    'Your Unicode membership receipt',
  ])('avoids false penalties for "%s"', (originalSubject) => {
    const result = calculateConfidence({
      amount: 15,
      billingCycle: 'monthly',
      originalSubject,
    });

    expect(result.score).toBe(40);
    expect(result.signals).not.toContain(NEGATIVE_SIGNAL);
  });

  it.each([
    'Your code: 123456',
    'Your CODE is 123456',
    'Enter your passcode',
    'Your OTP is 456789',
    'Use this code.',
  ])('preserves genuine security penalties for "%s"', (originalSubject) => {
    const result = calculateConfidence({
      amount: 15,
      billingCycle: 'monthly',
      originalSubject,
    });

    expect(result.score).toBe(20);
    expect(result.signals).toContain(NEGATIVE_SIGNAL);
  });

  it('penalizes a genuine security keyword alongside a vendor name', () => {
    const result = calculateConfidence({
      amount: 15,
      billingCycle: 'monthly',
      originalSubject: 'Your LeetCode login code',
    });

    expect(result.score).toBe(20);
    expect(result.signals.filter(
      signal => signal === NEGATIVE_SIGNAL
    )).toHaveLength(1);
  });

  it('awards transaction keyword points only once for repeated matches', () => {
    const result = calculateConfidence({
      transactionTypes: ['invoice', 'invoice', 'receipt', 'renewal'],
    });

    expect(result.score).toBe(10);
    expect(result.signals).toHaveLength(1);
  });
});
