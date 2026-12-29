import { describe, expect, it } from 'vitest';
import { resolveVendor } from '../src/services/vendorResolver.js';

describe('resolveVendor', () => {
  describe('exact regex matches', () => {
    it('matches known vendors from sender name, email, or subject', () => {
      expect(resolveVendor('Netflix, Inc.', 'info@mailer.netflix.com', 'Your receipt')).toEqual({
        name: 'Netflix',
        icon: 'netflix',
        method: 'REGEX_MATCH',
        confidence: 1.0,
      });

      expect(resolveVendor('Billing', 'noreply@openai.com', 'Your ChatGPT Plus invoice')).toEqual({
        name: 'ChatGPT',
        icon: 'chatgpt',
        method: 'REGEX_MATCH',
        confidence: 1.0,
      });

      expect(resolveVendor('', '', 'Welcome to Disney+ Annual Plan')).toEqual({
        name: 'Disney+',
        icon: 'disney_plus',
        method: 'REGEX_MATCH',
        confidence: 1.0,
      });
    });

    it('matches case-insensitively with extra whitespace', () => {
      const result = resolveVendor('  SPOTIFY  ', '  no-reply@spotify.com  ', '  Monthly Receipt  ');
      expect(result).toEqual({
        name: 'Spotify',
        icon: 'spotify',
        method: 'REGEX_MATCH',
        confidence: 1.0,
      });
    });
  });

  describe('fuzzy matching', () => {
    it('matches close typos via domain extraction using fuzzy similarity', () => {
      const result = resolveVendor('Billing', 'support@netflx.com', 'Invoice');
      expect(result).not.toBeNull();
      expect(result.name).toBe('Netflix');
      expect(result.icon).toBe('netflix');
      expect(result.method).toBe('FUZZY_MATCH');
      expect(result.confidence).toBeGreaterThan(0.4);
    });

    it('matches close typos via sender name when using a generic email domain', () => {
      const result = resolveVendor('Spotfy', 'alerts@gmail.com', 'Payment');
      expect(result).not.toBeNull();
      expect(result.name).toBe('Spotify');
      expect(result.method).toBe('FUZZY_MATCH');
      expect(result.confidence).toBeGreaterThan(0.4);
    });
  });

  describe('unknown vendors and fallback extraction', () => {
    it('extracts capitalized domain name for unknown custom domains', () => {
      const result = resolveVendor('Support', 'billing@mail.linearapp.io', 'Receipt');
      expect(result).toEqual({
        name: 'Linearapp',
        icon: 'default',
        method: 'EXTRACTION',
        confidence: 0.3,
      });
    });

    it('extracts domain from RFC 5322 formatted sender header', () => {
      const result = resolveVendor('Acme Cloud <billing@acmecloud.com>', 'Acme Cloud <billing@acmecloud.com>', 'Invoice');
      expect(result).toEqual({
        name: 'Acmecloud',
        icon: 'default',
        method: 'EXTRACTION',
        confidence: 0.3,
      });
    });

    it('skips generic email domains and falls back to cleaned sender name', () => {
      const result = resolveVendor('"Indie Newsletter" <owner@gmail.com>', 'owner@gmail.com', 'Receipt');
      expect(result).toEqual({
        name: 'Indie Newsletter',
        icon: 'default',
        method: 'EXTRACTION',
        confidence: 0.3,
      });
    });

    it('returns null when only a generic email address is provided with no sender name', () => {
      expect(resolveVendor('', 'someone@gmail.com', 'Hello')).toBeNull();
    });
  });

  describe('malformed, null, undefined, and non-string inputs', () => {
    it('returns null for empty, whitespace-only, or omitted arguments', () => {
      expect(resolveVendor()).toBeNull();
      expect(resolveVendor('', '', '')).toBeNull();
      expect(resolveVendor('   ', '   ', '   ')).toBeNull();
      expect(resolveVendor('""', '<>', '   ')).toBeNull();
    });

    it('handles null, undefined, numbers, objects, and arrays without throwing', () => {
      expect(() => resolveVendor(null, null, null)).not.toThrow();
      expect(resolveVendor(null, null, null)).toBeNull();

      expect(() => resolveVendor(123, { email: 'a@b.com' }, ['sub'])).not.toThrow();
      expect(resolveVendor(123, { email: 'a@b.com' }, ['sub'])).toBeNull();

      expect(resolveVendor(null, 'billing@spotify.com', undefined)).toEqual({
        name: 'Spotify',
        icon: 'spotify',
        method: 'REGEX_MATCH',
        confidence: 1.0,
      });
    });
  });
});
