import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { Subscription } from '../src/models/Subscription.js';
import { SUBSCRIPTION_STATUS } from '../src/constants/subscription.constants.js';
import {
  DEFAULT_FX_RATES,
  buildCurrencyAnalytics,
  clearFxCache,
  convertAmount,
  getFxSnapshot,
} from '../src/services/currencyConverter.js';

const verifyTokenMock = vi.hoisted(() => vi.fn());

vi.mock('@clerk/backend', () => ({
  verifyToken: verifyTokenMock,
}));

const app = createApp();

describe('Multi-Currency Analytics Normalization (#528)', () => {
  const originalRatesEnv = process.env.FX_RATES_JSON;
  const originalApiUrl = process.env.FX_RATES_API_URL;
  const originalUpdatedAt = process.env.FX_RATES_UPDATED_AT;
  let storedSubs;

  beforeEach(() => {
    process.env.CLERK_SECRET_KEY = 'sk_test_mock_key';
    delete process.env.FX_RATES_JSON;
    delete process.env.FX_RATES_API_URL;
    delete process.env.FX_RATES_UPDATED_AT;
    clearFxCache();

    storedSubs = [];

    verifyTokenMock.mockImplementation(async (token) => {
      if (token === 'token-user-a') return { sub: 'user_a' };
      if (token === 'token-user-b') return { sub: 'user_b' };
      throw new Error('Invalid token');
    });

    vi.spyOn(Subscription, 'find').mockImplementation((query = {}) => ({
      lean: async () =>
        storedSubs.filter((s) => {
          if (query.userId && s.userId !== query.userId) return false;
          if (query.status?.$ne && s.status === query.status.$ne) return false;
          return true;
        }),
    }));
  });

  afterEach(() => {
    if (originalRatesEnv === undefined) delete process.env.FX_RATES_JSON;
    else process.env.FX_RATES_JSON = originalRatesEnv;
    if (originalApiUrl === undefined) delete process.env.FX_RATES_API_URL;
    else process.env.FX_RATES_API_URL = originalApiUrl;
    if (originalUpdatedAt === undefined) delete process.env.FX_RATES_UPDATED_AT;
    else process.env.FX_RATES_UPDATED_AT = originalUpdatedAt;
    clearFxCache();
  });

  it('normalizes mixed USD, INR, EUR, and GBP subscriptions without raw summing', () => {
    const subs = [
      {
        amount: 830,
        currency: 'INR',
        billingCycle: 'monthly',
        category: 'entertainment',
        status: SUBSCRIPTION_STATUS.ACTIVE,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      {
        amount: 10,
        currency: 'USD',
        billingCycle: 'monthly',
        category: 'entertainment',
        status: SUBSCRIPTION_STATUS.ACTIVE,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      {
        amount: 92,
        currency: 'EUR',
        billingCycle: 'yearly', // 92/12 EUR = 100/12 USD monthly
        category: 'productivity',
        status: SUBSCRIPTION_STATUS.ACTIVE,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      {
        amount: 7.8,
        currency: 'GBP',
        billingCycle: 'monthly', // 10 USD monthly
        category: 'music',
        status: SUBSCRIPTION_STATUS.ACTIVE,
        isTrial: true,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      {
        amount: 999,
        currency: 'USD',
        billingCycle: 'monthly',
        category: 'other',
        status: SUBSCRIPTION_STATUS.CANCELLED,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    ];

    const result = buildCurrencyAnalytics(subs, {
      displayCurrency: 'USD',
      now: new Date('2026-12-24T00:00:00.000Z'),
    });

    // Expected USD monthly: 10 (INR) + 10 (USD) + 8.3333.. (EUR) + 10 (GBP) = 38.33
    expect(result.overview.monthlySpend).toBe(38.33);
    expect(result.overview.yearlySpend).toBe(460);
    expect(result.overview.activeCount).toBe(4);
    expect(result.overview.trialCount).toBe(1);
    expect(result.overview.hasMixedCurrencies).toBe(true);
    expect(result.overview.isEstimated).toBe(true);
    expect(result.overview.currency).toBe('USD');
    expect(result.overview.rateTimestamp).toBeTruthy();

    // Native precision is preserved per currency
    const inrBucket = result.byCurrency.find((b) => b.currency === 'INR');
    expect(inrBucket).toMatchObject({
      currency: 'INR',
      monthlyTotal: 830,
      yearlyTotal: 9960,
      convertedMonthlyTotal: 10,
      count: 1,
      isSupported: true,
    });

    const entCategory = result.categories.find((c) => c.category === 'entertainment');
    expect(entCategory.spend).toBe(20);
    expect(entCategory.hasMixedCurrencies).toBe(true);
  });

  it('converts ₹830 + $10 into INR as ₹1,660.00 (never ₹840)', () => {
    const subs = [
      { amount: 830, currency: 'INR', billingCycle: 'monthly', status: 'active' },
      { amount: 10, currency: 'USD', billingCycle: 'monthly', status: 'active' },
    ];

    const result = buildCurrencyAnalytics(subs, { displayCurrency: 'INR' });
    expect(result.overview.monthlySpend).toBe(1660);
    expect(result.overview.yearlySpend).toBe(19920);
    expect(result.overview.currency).toBe('INR');
  });

  it('handles unknown/unsupported currencies gracefully without producing NaN', () => {
    const conv = convertAmount(50, 'XYZ', 'USD', DEFAULT_FX_RATES);
    expect(Number.isNaN(conv.amount)).toBe(false);
    expect(conv.isSupported).toBe(false);
    expect(conv.warning).toContain('XYZ');

    const analytics = buildCurrencyAnalytics(
      [
        { amount: 25, currency: 'XYZ', billingCycle: 'monthly', status: 'active' },
        { amount: 10, currency: 'USD', billingCycle: 'monthly', status: 'active' },
      ],
      { displayCurrency: 'NOPE' }
    );

    expect(Number.isNaN(analytics.overview.monthlySpend)).toBe(false);
    expect(analytics.overview.currency).toBe('USD');
    expect(analytics.fx.unsupportedDisplayCurrency).toBe('NOPE');
    expect(analytics.overview.unsupportedCurrencies).toEqual(['XYZ']);
    expect(analytics.byCurrency.find((b) => b.currency === 'XYZ')?.isSupported).toBe(false);
  });

  it('validates FX_RATES_JSON override and ignores malformed values', async () => {
    process.env.FX_RATES_JSON = JSON.stringify({ INR: 84, BAD: -5, EUR: 'not-a-num' });
    process.env.FX_RATES_UPDATED_AT = '2026-12-20T12:00:00Z';

    const configured = await getFxSnapshot();
    expect(configured.source).toBe('configured');
    expect(configured.rates.INR).toBe(84);
    expect(configured.rates.EUR).toBe(DEFAULT_FX_RATES.EUR);
    expect(configured.rates.BAD).toBeUndefined();
    expect(configured.rateTimestamp).toBe('2026-12-20T12:00:00.000Z');

    process.env.FX_RATES_JSON = '{invalid json';
    const fallback = await getFxSnapshot();
    expect(fallback.source).toBe('static');
    expect(fallback.rates.INR).toBe(DEFAULT_FX_RATES.INR);
  });

  it('caches live FX responses and falls back cleanly on network error', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        rates: { USD: 1, INR: 85, EUR: 0.9 },
        time_last_update_utc: '2026-12-24T00:00:00Z',
      }),
    });

    const first = await getFxSnapshot({
      apiUrl: 'https://fx.example.test/latest',
      fetchImpl: fetchMock,
      now: 1000,
    });
    const second = await getFxSnapshot({
      apiUrl: 'https://fx.example.test/latest',
      fetchImpl: fetchMock,
      now: 2000,
    });

    expect(first.source).toBe('live');
    expect(first.isEstimated).toBe(false);
    expect(second.rates.INR).toBe(85);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    clearFxCache();
    const failingFetch = vi.fn().mockRejectedValue(new Error('network down'));
    const fallback = await getFxSnapshot({
      apiUrl: 'https://fx.example.test/latest',
      fetchImpl: failingFetch,
    });
    expect(fallback.source).toBe('static');
    expect(fallback.isEstimated).toBe(true);
  });

  it('serves user-isolated normalized analytics from GET /api/analytics/overview?displayCurrency=', async () => {
    storedSubs.push(
      {
        userId: 'user_a',
        amount: 830,
        currency: 'INR',
        billingCycle: 'monthly',
        category: 'entertainment',
        status: SUBSCRIPTION_STATUS.ACTIVE,
        createdAt: new Date('2026-12-01T00:00:00Z'),
      },
      {
        userId: 'user_a',
        amount: 10,
        currency: 'USD',
        billingCycle: 'monthly',
        category: 'productivity',
        status: SUBSCRIPTION_STATUS.ACTIVE,
        createdAt: new Date('2026-12-01T00:00:00Z'),
      },
      {
        userId: 'user_b',
        amount: 500,
        currency: 'USD',
        billingCycle: 'monthly',
        category: 'other',
        status: SUBSCRIPTION_STATUS.ACTIVE,
        createdAt: new Date('2026-12-01T00:00:00Z'),
      }
    );

    const res = await request(app)
      .get('/api/analytics/overview?displayCurrency=EUR')
      .set('Authorization', 'Bearer token-user-a');

    expect(res.status).toBe(200);
    expect(res.body.overview.currency).toBe('EUR');
    // 20 USD * 0.92 = 18.40 EUR
    expect(res.body.overview.monthlySpend).toBe(18.4);
    expect(res.body.overview.activeCount).toBe(2);
    expect(res.body.byCurrency).toHaveLength(2);
    expect(res.body.fx.displayCurrency).toBe('EUR');
    expect(res.body.fx.rateTimestamp).toBeTruthy();

    // Unauthenticated request rejected
    const unauthRes = await request(app).get('/api/analytics/overview');
    expect(unauthRes.status).toBe(401);
  });
});
