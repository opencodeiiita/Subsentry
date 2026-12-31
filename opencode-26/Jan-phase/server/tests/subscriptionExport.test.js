import { describe, expect, it } from 'vitest';
import { encodeCsvCell, toCsv } from '../src/services/subscriptionExport.js';

describe('CSV serialization', () => {
  it.each(['=1+1', '+1', '-1', '@A1', '\ttext', '\rtext', '\ntext', '  =1+1', '＝1+1'])(
    'neutralizes potentially dangerous prefix in %j',
    (value) => expect(encodeCsvCell(value)).toBe('"' + "'" + value + '"')
  );

  it('quotes and escapes separators, quotes and embedded line breaks', () => {
    expect(encodeCsvCell('Music, "Family"\nPlan')).toBe('"Music, ""Family""\nPlan"');
  });

  it('preserves numeric values, booleans, dates and empty fields', () => {
    expect(encodeCsvCell(12.5)).toBe('"12.5"');
    expect(encodeCsvCell(false)).toBe('"false"');
    expect(encodeCsvCell(new Date('2030-02-03'))).toBe('"2030-02-03T00:00:00.000Z"');
    expect(encodeCsvCell(null)).toBe('""');
  });

  it('exports a stable list of public fields, excluding internal metadata', () => {
    const csv = toCsv([{ name: 'plan', userId: 'private', _id: 'private', sourceCandidateId: 'private' }]);
    expect(csv).toBe('name,amount,currency,billingCycle,category,renewalDate,isTrial,trialEndsAt,source,status,createdAt,updatedAt\r\n"plan","","","","","","","","","","",""\r\n');
    expect(csv).not.toContain('private');
  });

  it('produces a header-only file for an empty result', () => {
    expect(toCsv([])).toBe('name,amount,currency,billingCycle,category,renewalDate,isTrial,trialEndsAt,source,status,createdAt,updatedAt\r\n');
  });
});
