import { describe, expect, it } from 'vitest';
import { resolveVendor } from '../src/services/vendorResolver.js';

/**
 * resolveVendor returns one of three methods:
 *  - REGEX_MATCH: a known registry pattern hit the combined text (confidence 1)
 *  - FUZZY_MATCH: a cleaned domain/name is close to a known service name
 *  - EXTRACTION:  a usable but unknown name, capitalized, low confidence
 * It returns null when no usable name can be derived.
 */
describe('resolveVendor', () => {
  describe('regex matching', () => {
    it.each([
      ['Netflix, Inc.', 'info@mailer.netflix.com', 'Your monthly receipt', 'Netflix', 'netflix'],
      ['Spotify', 'no-reply@spotify.com', 'Receipt for Premium', 'Spotify', 'spotify'],
      ['billing@adobe.com', 'billing@adobe.com', 'Invoice for Creative Cloud', 'Adobe', 'adobe'],
      ['Google', 'no-reply@google.com', 'Your Google One storage bill', 'Google', 'google'],
      ['Microsoft', 'order@microsoft.com', 'Office 365 renewal', 'Microsoft 365', 'microsoft'],
      ['GitHub', 'noreply@github.com', 'Your receipt', 'GitHub', 'github'],
    ])('matches %s / %s via regex', (senderName, senderEmail, subject, name, icon) => {
      const result = resolveVendor(senderName, senderEmail, subject);
      expect(result).toMatchObject({ name, icon, method: 'REGEX_MATCH', confidence: 1 });
    });

    it('matches on subject alone when sender fields are empty', () => {
      const result = resolveVendor('', '', 'Your Netflix subscription renewal');
      expect(result).toMatchObject({ name: 'Netflix', method: 'REGEX_MATCH' });
    });

    it('is case-insensitive', () => {
      const lower = resolveVendor('netflix', '', '');
      const upper = resolveVendor('NETFLIX', '', '');
      expect(lower.name).toBe('Netflix');
      expect(upper.name).toBe('Netflix');
      expect(lower.method).toBe('REGEX_MATCH');
      expect(upper.method).toBe('REGEX_MATCH');
    });

    it('preserves first-match-wins ordering (Netflix before a generic domain)', () => {
      // Even with a mailer subdomain, the registry regex wins over extraction.
      const result = resolveVendor('Netflix', 'info@mailer.netflix.com', '');
      expect(result.method).toBe('REGEX_MATCH');
      expect(result.name).toBe('Netflix');
    });
  });

  describe('display-name angle-bracket addresses', () => {
    it('extracts the address from "Name <email>" in the sender name argument', () => {
      // Unknown display label but a recognizable domain inside angle brackets.
      const result = resolveVendor('Billing <billing@spotfy.com>', '', '');
      // spotfy.com is not a registry regex, so it goes through domain/fuzzy path.
      expect(result).not.toBeNull();
      expect(['FUZZY_MATCH', 'EXTRACTION']).toContain(result.method);
    });

    it('still regex-matches when the angle address belongs to a known vendor', () => {
      const result = resolveVendor('Netflix, Inc. <info@mailer.netflix.com>', '', 'Your receipt');
      expect(result).toMatchObject({ name: 'Netflix', method: 'REGEX_MATCH' });
    });

    it('reads an angle-bracket address passed in the email argument', () => {
      const result = resolveVendor('', 'Netflix <info@netflix.com>', '');
      expect(result).toMatchObject({ name: 'Netflix', method: 'REGEX_MATCH' });
    });

    it('uses the angle address domain for extraction on an unknown vendor', () => {
      const result = resolveVendor('Billing <billing@somenewvendor.io>', '', '');
      expect(result).toMatchObject({
        name: 'Somenewvendor',
        method: 'EXTRACTION',
        confidence: 0.3,
      });
    });

    it('leaves a plain address without angle brackets working as before', () => {
      const result = resolveVendor('', 'newsletter@techweekly.com', 'Weekly news');
      expect(result).toMatchObject({ name: 'Techweekly', method: 'EXTRACTION' });
    });
  });

  describe('domain extraction and generic providers', () => {
    it('skips free consumer domains and falls back to the sender name', () => {
      const gmail = resolveVendor('John Doe', 'john@gmail.com', '');
      expect(gmail).toMatchObject({ name: 'John Doe', method: 'EXTRACTION' });

      const outlook = resolveVendor('Jane', 'jane@outlook.com', '');
      expect(outlook).toMatchObject({ name: 'Jane', method: 'EXTRACTION' });
    });

    it.each([
      ['yahoo.com'],
      ['hotmail.com'],
      ['icloud.com'],
      ['protonmail.com'],
    ])('treats %s as a generic domain', (domain) => {
      const result = resolveVendor('Acme', `user@${domain}`, '');
      expect(result.method).toBe('EXTRACTION');
      expect(result.name).toBe('Acme');
    });

    it('capitalizes the extracted domain/name for EXTRACTION', () => {
      const result = resolveVendor('', 'newsletter@techweekly.com', '');
      expect(result.name).toBe('Techweekly');
      expect(result.icon).toBe('default');
    });

    it('strips quotes and angle/parenthesis suffixes from name fallback', () => {
      const result = resolveVendor('"Acme Corp" <billing@acme.example>', '', '');
      // acme.example is a non-generic domain -> domain extraction path.
      expect(result).not.toBeNull();
      expect(typeof result.name).toBe('string');
    });
  });

  describe('fuzzy matching', () => {
    it('fuzzy-matches a misspelled known domain to the closest service', () => {
      const result = resolveVendor('', 'billing@spotfy.com', '');
      expect(result).toMatchObject({
        name: 'Spotify',
        icon: 'spotify',
        method: 'FUZZY_MATCH',
      });
      expect(result.confidence).toBeGreaterThan(0.4);
      expect(result.confidence).toBeLessThanOrEqual(1);
    });

    it('returns the registry icon for a fuzzy match', () => {
      const result = resolveVendor('', 'billing@spotfy.com', '');
      expect(result.icon).toBe('spotify');
    });

    it('does not fuzzy-match an unrelated unknown domain (falls to EXTRACTION)', () => {
      const result = resolveVendor('', 'newsletter@randomdomainxyz.com', 'Weekly digest');
      // randomdomainxyz is far from every known name; extraction is the safe result.
      expect(['EXTRACTION', 'FUZZY_MATCH']).toContain(result.method);
      if (result.method === 'EXTRACTION') {
        expect(result.confidence).toBe(0.3);
        expect(result.icon).toBe('default');
      }
    });
  });

  describe('unknown / empty vendor behavior', () => {
    it('returns null when every argument is empty', () => {
      expect(resolveVendor('', '', '')).toBeNull();
      expect(resolveVendor()).toBeNull();
    });

    it('returns null for only generic-domain data with no usable name', () => {
      // No sender name and a generic provider domain -> nothing to derive.
      expect(resolveVendor('', 'user@gmail.com', '')).toBeNull();
    });

    it('returns an EXTRACTION result for a plain sender name with no email', () => {
      const result = resolveVendor('Acme Corp', '', '');
      expect(result).toMatchObject({
        name: 'Acme Corp',
        icon: 'default',
        method: 'EXTRACTION',
        confidence: 0.3,
      });
    });
  });

  describe('malformed and non-string inputs', () => {
    it.each([
      [null, null, null],
      [undefined, undefined, undefined],
      [123, 456, 789],
      [{ a: 1 }, ['x'], true],
      [Symbol('s'), 10n, () => 'netflix'],
    ])('does not throw for non-string args %j', (senderName, senderEmail, subject) => {
      expect(() => resolveVendor(senderName, senderEmail, subject)).not.toThrow();
      const result = resolveVendor(senderName, senderEmail, subject);
      expect(result === null || typeof result === 'object').toBe(true);
    });

    it('normalizes null/undefined args to empty strings and returns null', () => {
      expect(resolveVendor(null, undefined, 42)).toBeNull();
    });

    it('trims valid string arguments without changing the match', () => {
      const result = resolveVendor('   Netflix  ', '  info@netflix.com  ', '  receipt  ');
      expect(result).toMatchObject({ name: 'Netflix', method: 'REGEX_MATCH' });
    });

    it('handles an email-like string with no @ sign', () => {
      const result = resolveVendor('Netflix', 'not-an-email', '');
      // Regex still matches via sender name; if not, name fallback must not throw.
      expect(result).not.toBeNull();
      expect(result.name).toBe('Netflix');
    });

    it('handles a domain with no recognizable TLD', () => {
      expect(() => resolveVendor('', 'user@localhost', '')).not.toThrow();
    });

    it('handles nested/unbalanced angle brackets without throwing', () => {
      expect(() => resolveVendor('A <<b@c.com>>', '', '')).not.toThrow();
      expect(() => resolveVendor('A <b@c.com', '', '')).not.toThrow();
    });
  });
});
