import { describe, expect, it } from 'vitest';
import { resolveVendor } from '../src/services/vendorResolver.js';

describe('resolveVendor', () => {
  describe('exact regex matches', () => {
    it.each([
      ['Netflix, Inc.', 'info@mailer.netflix.com', 'Your receipt', 'Netflix', 'netflix'],
      ['Spotify Billing', 'no-reply@spotify.com', 'Monthly invoice', 'Spotify', 'spotify'],
      ['', 'billing@amazon.com', 'Your Amazon Prime membership renewed', 'Amazon Prime', 'amazon_prime'],
      ['Disney+ Support', 'help@disneyplus.com', 'Subscription update', 'Disney+', 'disney_plus'],
      ['', 'no-reply@youtube.com', 'Your YouTube Music receipt', 'YouTube Premium', 'youtube'],
      ['', 'billing@openai.com', 'ChatGPT Plus invoice', 'ChatGPT', 'chatgpt'],
      ['Anthropic Billing', 'invoice@mail.anthropic.com', 'Your Claude Pro receipt', 'Claude', 'claude'],
      ['Microsoft', 'billing@microsoft.com', 'Microsoft 365 subscription', 'Microsoft 365', 'microsoft'],
      ['AWS Billing', 'no-reply@amazonaws.com', 'Amazon Web Services bill', 'AWS', 'aws'],
      ['', 'support@digitalocean.com', 'Digital Ocean invoice', 'DigitalOcean', 'digital_ocean'],
    ])(
      'matches %s / %s / %s as %s via REGEX_MATCH',
      (senderName, senderEmail, subject, expectedName, expectedIcon) => {
        const result = resolveVendor(senderName, senderEmail, subject);
        expect(result).toEqual({
          name: expectedName,
          icon: expectedIcon,
          method: 'REGEX_MATCH',
          confidence: 1.0,
        });
      }
    );

    it('handles multiline whitespace, tabs, and zero-width characters in inputs', () => {
      const result = resolveVendor(
        '  \u200BAmazon\t\n  Prime  ',
        '  billing@example.com  ',
        'Renewal\r\nNotice'
      );
      expect(result).toEqual({
        name: 'Amazon Prime',
        icon: 'amazon_prime',
        method: 'REGEX_MATCH',
        confidence: 1.0,
      });
    });
  });

  describe('fuzzy domain and sender matches', () => {
    it.each([
      ['', 'billing@netflx.com', 'Payment receipt', 'Netflix', 'netflix'],
      ['', 'support@spotfy.io', 'Subscription renewal', 'Spotify', 'spotify'],
      ['', 'team@dropbx.com', 'Plan renewed', 'Dropbox', 'dropbox'],
      ['', 'Support <help@SPOTFY.COM>', 'Your receipt', 'Spotify', 'spotify'],
      ['Gramarly', 'no-reply@gmail.com', 'Your invoice', 'Grammarly', 'grammarly'],
    ])(
      'resolves close typo %s / %s to %s via FUZZY_MATCH',
      (senderName, senderEmail, subject, expectedName, expectedIcon) => {
        const result = resolveVendor(senderName, senderEmail, subject);
        expect(result).not.toBeNull();
        expect(result.name).toBe(expectedName);
        expect(result.icon).toBe(expectedIcon);
        expect(result.method).toBe('FUZZY_MATCH');
        expect(result.confidence).toBeGreaterThan(0.4);
        expect(result.confidence).toBeLessThanOrEqual(1.0);
      }
    );
  });

  describe('unknown vendors and domain/sender fallback extraction', () => {
    it('extracts custom brand from subdomain email addresses', () => {
      expect(resolveVendor('', 'billing@mailer.raycast.com', 'Pro invoice')).toEqual({
        name: 'Raycast',
        icon: 'default',
        method: 'EXTRACTION',
        confidence: 0.3,
      });
    });

    it('extracts brand cleanly from angle-bracket RFC headers and multi-part TLDs', () => {
      expect(
        resolveVendor('Acme Cloud <billing@mailer.acmecloud.co.uk>', 'Acme Cloud <billing@mailer.acmecloud.co.uk>', 'Invoice')
      ).toEqual({
        name: 'Acmecloud',
        icon: 'default',
        method: 'EXTRACTION',
        confidence: 0.3,
      });
    });

    it.each(['gmail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'icloud.com', 'protonmail.com'])(
      'skips generic free-mail domain "%s" and falls back to cleaned senderName',
      (domain) => {
        const result = resolveVendor('"Linear Billing" <team@' + domain + '>', `team@${domain}`, 'Monthly invoice');
        expect(result).toEqual({
          name: 'Linear Billing',
          icon: 'default',
          method: 'EXTRACTION',
          confidence: 0.3,
        });
      }
    );

    it('returns null when only a generic email domain is present without senderName', () => {
      expect(resolveVendor('', 'someone@gmail.com', 'Monthly bill')).toBeNull();
    });
  });

  describe('malformed, empty, and non-string inputs', () => {
    it('returns null when called with no arguments or empty strings', () => {
      expect(resolveVendor()).toBeNull();
      expect(resolveVendor('', '', '')).toBeNull();
      expect(resolveVendor('   ', '\t\n', '\u200B  ')).toBeNull();
    });

    it.each([null, undefined, 123, true, false, {}, [], () => {}])(
      'handles non-string inputs (%p) safely without throwing',
      (badValue) => {
        expect(() => resolveVendor(badValue, badValue, badValue)).not.toThrow();
        expect(resolveVendor(badValue, badValue, badValue)).toBeNull();
      }
    );

    it('ignores non-string senderEmail/senderName while still resolving valid subject text', () => {
      expect(resolveVendor(null, { bad: true }, 'Your Netflix monthly receipt')).toEqual({
        name: 'Netflix',
        icon: 'netflix',
        method: 'REGEX_MATCH',
        confidence: 1.0,
      });
    });

    it('returns null for symbol-only or quote-only fallback names and malformed email headers', () => {
      expect(resolveVendor('"" <>', 'not-an-email', 'Receipt')).toBeNull();
      expect(resolveVendor('---', '@@@', 'Payment')).toBeNull();
    });
  });
});
