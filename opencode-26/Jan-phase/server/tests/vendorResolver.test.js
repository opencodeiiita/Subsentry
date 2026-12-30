import { describe, expect, it } from 'vitest';
import { resolveVendor } from '../src/services/vendorResolver.js';

describe('resolveVendor', () => {
  describe('exact regex matching', () => {
    it.each([
      ['Netflix, Inc.', 'info@mailer.netflix.com', 'Your receipt', 'Netflix', 'netflix'],
      ['Spotify', 'no-reply@spotify.com', 'Monthly renewal', 'Spotify', 'spotify'],
      ['Billing', 'billing@example.com', 'Your Amazon Prime membership renewed', 'Amazon Prime', 'amazon_prime'],
      ['YouTube', 'noreply@youtube.com', 'YouTube Premium invoice', 'YouTube Premium', 'youtube'],
      ['Microsoft', 'billing@microsoft.com', 'Microsoft 365 Family renewal', 'Microsoft 365', 'microsoft'],
      ['Adobe Billing', 'no-reply@adobe.com', 'Creative Cloud invoice', 'Adobe', 'adobe'],
      ['OpenAI', 'noreply@tm.openai.com', 'ChatGPT Plus receipt', 'ChatGPT', 'chatgpt'],
      ['Anthropic', 'billing@mail.anthropic.com', 'Claude Pro subscription', 'Claude', 'claude'],
      ['GitHub', 'noreply@github.com', 'GitHub Copilot receipt', 'GitHub', 'github'],
      ['Amazon Web Services', 'no-reply@aws.amazon.com', 'AWS billing statement', 'AWS', 'aws'],
    ])('resolves %s (%s) to %s', (senderName, senderEmail, subject, name, icon) => {
      expect(resolveVendor(senderName, senderEmail, subject)).toEqual({
        name,
        icon,
        method: 'REGEX_MATCH',
        confidence: 1.0,
      });
    });

    it.each([
      ['Pineapple Bakery', 'orders@pineapple.example', 'Fresh pineapple delivery'],
      ['Canvas Studio', 'hello@canvasstudio.example', 'Your canvas print shipped'],
      ['Zoomed Photos', 'team@zoomed.example', 'Your order receipt'],
      ['Legal Digest', 'news@lawsdigest.example', 'Weekly laws update'],
    ])('avoids false regex matches for "%s"', (senderName, senderEmail, subject) => {
      const result = resolveVendor(senderName, senderEmail, subject);
      expect(result?.method).not.toBe('REGEX_MATCH');
    });
  });

  describe('fuzzy matching', () => {
    it.each([
      ['Netflx Billing', 'billing@netflx.com', 'Netflix', 'netflix'],
      ['', 'info@spotfy.com', 'Spotify', 'spotify'],
      ['', 'alerts@DROPBX.com', 'Dropbox', 'dropbox'],
    ])('matches misspelled or differently cased domains (%s / %s) to %s', (senderName, senderEmail, name, icon) => {
      const result = resolveVendor(senderName, senderEmail, 'Subscription receipt');
      expect(result).toMatchObject({
        name,
        icon,
        method: 'FUZZY_MATCH',
      });
      expect(result.confidence).toBeGreaterThan(0.4);
    });
  });

  describe('domain and display-name extraction', () => {
    it('extracts custom corporate domain cleanly', () => {
      expect(resolveVendor('Billing', 'billing@figma.com', 'Monthly invoice')).toEqual({
        name: 'Figma',
        icon: 'default',
        method: 'EXTRACTION',
        confidence: 0.3,
      });
    });

    it('extracts domain from angle-bracketed sender when both name and email share raw header', () => {
      const header = 'Billing Team <billing@acme-tools.io>';
      expect(resolveVendor(header, header, 'Monthly invoice')).toEqual({
        name: 'Acme-tools',
        icon: 'default',
        method: 'EXTRACTION',
        confidence: 0.3,
      });
    });

    it('extracts registrable label rather than "co" from multi-part ccTLD domains', () => {
      expect(resolveVendor('Support', 'billing@mail.linear-app.co.uk', 'Receipt')).toEqual({
        name: 'Linear-app',
        icon: 'default',
        method: 'EXTRACTION',
        confidence: 0.3,
      });
    });

    it.each(['gmail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'icloud.com', 'protonmail.com'])(
      'skips generic domain %s and falls back to cleaned sender display name',
      (domain) => {
        expect(resolveVendor(`"Acme Fitness" <billing@${domain}>`, `billing@${domain}`, 'Membership')).toEqual({
          name: 'Acme Fitness',
          icon: 'default',
          method: 'EXTRACTION',
          confidence: 0.3,
        });
      }
    );

    it('returns null when only a generic no-reply address is present', () => {
      expect(resolveVendor('no-reply@gmail.com', 'no-reply@gmail.com', 'Receipt')).toBeNull();
    });
  });

  describe('whitespace and encoding edge cases', () => {
    it('joins adjacent encoded words across a folded sender header', () => {
      const sender = '=?UTF-8?Q?Net?=\r\n\t=?UTF-8?B?ZmxpeA==?=';
      expect(resolveVendor(sender, null, undefined)).toMatchObject({
        name: 'Netflix', method: 'REGEX_MATCH', confidence: 1,
      });
    });

    it('keeps intentional spaces inside encoded words', () => {
      const sender = '=?UTF-8?Q?Quartz_?= =?UTF-8?Q?Labs?=';
      expect(resolveVendor(sender)?.name).toBe('Quartz Labs');
    });

    it('normalizes extra whitespace and zero-width characters', () => {
      expect(resolveVendor('  Net\u200Bflix \n\t Billing  ', 'info@netflix.com', 'Receipt')).toEqual({
        name: 'Netflix',
        icon: 'netflix',
        method: 'REGEX_MATCH',
        confidence: 1.0,
      });
    });

    it('decodes HTML entities and RFC 2047 UTF-8 encoded words', () => {
      const qpSubject = '=?UTF-8?Q?Your_Spotify_Receipt?=';
      const b64Name = `=?UTF-8?B?${Buffer.from('Netflix Billing').toString('base64')}?=`;

      expect(resolveVendor('Support', 'billing@custom.example', qpSubject).name).toBe('Spotify');
      expect(resolveVendor(b64Name, 'help@custom.example', 'Invoice').name).toBe('Netflix');
      expect(resolveVendor('Netflix&#39;s Billing &amp; Support', 'info@example.com', 'Plan').name).toBe('Netflix');
    });
  });

  describe('malformed inputs', () => {
    it.each([
      [undefined, undefined, undefined],
      [null, null, null],
      ['', '', ''],
      ['   ', '   ', '   '],
      [123, 456, 789],
      [{ name: 'Netflix' }, ['info@netflix.com'], true],
      [Object.create(null), Object.create(null), Object.create(null)],
      [Symbol('name'), Symbol('email'), Symbol('subject')],
      [() => 'Netflix', () => 'a@b.com', () => 'Receipt'],
    ])('handles malformed arguments (%j, %j, %j) without throwing', (senderName, senderEmail, subject) => {
      expect(() => resolveVendor(senderName, senderEmail, subject)).not.toThrow();
      expect(resolveVendor(senderName, senderEmail, subject)).toBeNull();
    });

    it('still resolves when only one valid field is a string and others are malformed', () => {
      expect(resolveVendor(null, 42, 'Your Spotify subscription receipt')).toEqual({
        name: 'Spotify',
        icon: 'spotify',
        method: 'REGEX_MATCH',
        confidence: 1.0,
      });
    });
  });
});

describe('look-alike vendor names', () => {
  it.each([
    ['billing@pineapple.com', 'Pineapple'],
    ['news@slackline.io', 'Slackline'],
  ])('does not fuzzy match %s to a shorter known service', (email, name) => {
    expect(resolveVendor('', email, 'Receipt')).toMatchObject({ name, method: 'EXTRACTION' });
  });
});

describe('official brand domain variants', () => {
  it.each([
    ['billing@slackhq.com', 'Slack'],
    ['team@makenotion.com', 'Notion'],
    ['billing@zoomgov.com', 'Zoom'],
  ])('still matches %s to %s', (email, name) => {
    expect(resolveVendor('', email, 'Receipt')).toMatchObject({ name, method: 'FUZZY_MATCH' });
  });
});
