import { afterEach, describe, expect, it, vi } from 'vitest';
import { getAnalyticsOverview, getPreferences, getSubscriptionsExport, updatePreferences } from './api';

afterEach(() => vi.unstubAllGlobals());

function response(data: unknown, status = 200) {
  const mock = vi.fn().mockResolvedValue(new Response(JSON.stringify(data), {
    status, headers: { 'Content-Type': 'application/json' },
  }));
  vi.stubGlobal('fetch', mock);
  return mock;
}

describe('display currency and export API client', () => {
  it('loads the preference with authentication and caching disabled', async () => {
    const fetch = response({ displayCurrency: 'JPY' });
    expect(await getPreferences('test-token')).toEqual({ displayCurrency: 'JPY' });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/\/api\/preferences$/), {
      headers: { Authorization: 'Bearer test-token' }, cache: 'no-store',
    });
  });

  it('PATCH sends only the currency and never an owner ID', async () => {
    const fetch = response({ displayCurrency: 'EUR' });
    expect(await updatePreferences('test-token', 'EUR')).toEqual({ displayCurrency: 'EUR' });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/\/api\/preferences$/), {
      method: 'PATCH',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayCurrency: 'EUR' }),
    });
  });

  it('normalizes flagged analytics rows into the subscriptions currency note', async () => {
    const flagged = { id: 's1', name: 'Legacy', amount: 3, currency: 'XYZ', reason: 'UNSUPPORTED_CURRENCY' };
    response({ displayCurrency: 'USD', flaggedItems: [flagged] });
    expect((await getAnalyticsOverview('test-token', 'USD')).unconverted).toEqual([flagged]);
    response({ displayCurrency: 'USD', flaggedItems: [] });
    expect((await getAnalyticsOverview('test-token', 'USD')).unconverted).toEqual([]);
  });

  it.each(['csv', 'json'] as const)('requests a %s download and returns the actual response Blob', async format => {
    const fetch = vi.fn().mockResolvedValue(new Response('fixture export'));
    vi.stubGlobal('fetch', fetch);
    const blob = await getSubscriptionsExport('test-token', format);
    expect(await blob.text()).toBe('fixture export');
    expect(fetch).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('/api/subscriptions/export?format=' + format), {
      headers: { Authorization: 'Bearer test-token' }, cache: 'no-store',
    });
  });

  it('rejects a failed export rather than downloading the error response', async () => {
    response({ error: { code: 'UNAUTHORIZED', message: 'Authentication required' } }, 401);
    await expect(getSubscriptionsExport('test-token', 'csv')).rejects.toThrow(/session has expired/);
  });
});
