import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { getOverview } from '../src/controllers/analytics.controller.js';
import { Subscription } from '../src/models/Subscription.js';
import { convert, loadRates, summarizeSpend, toMonthlyAmount } from '../src/services/currencyConverter.js';
import { startDb, stopDb } from './helpers/testDb.js';

const fx = {
  rates: { USD: 1, INR: 83, EUR: 0.8, GBP: 0.5 },
  rateTimestamp: '2026-01-15T00:00:00.000Z',
};
const sub = (amount, currency, extra = {}) => ({
  _id: `${currency}-${amount}`, name: `${currency} plan`, amount, currency, billingCycle: 'monthly', ...extra,
});

describe('convert', () => {
  it.each([
    [830, 'INR', 'USD', 10],
    [10, 'USD', 'INR', 830],
    [8, 'EUR', 'USD', 10],
    [5, 'GBP', 'EUR', 8],
    [830, ' inr ', 'usd', 10],
  ])('%s %s to %s is %s', (amount, from, to, expected) => {
    expect(convert(amount, from, to, fx.rates)).toBeCloseTo(expected, 10);
  });

  it('returns the exact amount when the currency does not change', () => {
    expect(convert(19.99, 'JPY', 'JPY', fx.rates)).toBe(19.99);
  });

  it.each([[10, 'JPY'], [10, 'constructor'], [NaN, 'USD'], [undefined, 'USD']])(
    'returns null for %s %s', (amount, from) => {
      expect(convert(amount, from, 'INR', fx.rates)).toBeNull();
    });
});

describe('toMonthlyAmount', () => {
  it.each([['monthly', 120], ['yearly', 10], ['weekly', 520], ['custom', 120]])(
    'normalizes a %s plan', (billingCycle, expected) => {
      expect(toMonthlyAmount({ amount: 120, billingCycle })).toBeCloseTo(expected, 10);
    });
});

describe('summarizeSpend', () => {
  it('converts INR 830 + USD 10 to USD 20, not 840', () => {
    const result = summarizeSpend([sub(830, 'INR'), sub(10, 'USD')], 'USD', fx);
    expect(result).toMatchObject({
      displayCurrency: 'USD', monthlySpend: 20, yearlySpend: 240, isEstimated: true,
      rateTimestamp: fx.rateTimestamp, unconverted: [],
    });
    expect(result.byCurrency).toEqual([
      { currency: 'INR', monthlyTotal: 830, yearlyTotal: 9960, count: 1 },
      { currency: 'USD', monthlyTotal: 10, yearlyTotal: 120, count: 1 },
    ]);
  });

  it('adds up all four currencies in any display currency', () => {
    const subs = [sub(10, 'USD'), sub(830, 'INR'), sub(8, 'EUR'), sub(5, 'GBP')];
    expect(summarizeSpend(subs, 'USD', fx).monthlySpend).toBe(40);
    expect(summarizeSpend(subs, 'INR', fx).monthlySpend).toBe(3320);
    expect(summarizeSpend(subs, 'GBP', fx).monthlySpend).toBe(20);
  });

  it('is not an estimate when everything is already in the display currency', () => {
    expect(summarizeSpend([sub(499, 'INR'), sub(199, 'INR')], 'INR', fx))
      .toMatchObject({ monthlySpend: 698, isEstimated: false });
  });

  it('is an estimate when a single foreign currency is converted', () => {
    expect(summarizeSpend([sub(830, 'INR')], 'USD', fx).isEstimated).toBe(true);
  });

  it('flags an unsupported currency, keeps its raw total and leaves it out of the sum', () => {
    const result = summarizeSpend([sub(10, 'USD'), sub(1500, 'JPY')], 'USD', fx);
    expect(result.monthlySpend).toBe(10);
    expect(result.isEstimated).toBe(false);
    expect(result.unconverted).toEqual([
      { id: 'JPY-1500', name: 'JPY plan', amount: 1500, currency: 'JPY', billingCycle: 'monthly' },
    ]);
    expect(result.byCurrency).toContainEqual({ currency: 'JPY', monthlyTotal: 1500, yearlyTotal: 18000, count: 1 });
  });

  it('keeps yearly prices exact', () => {
    expect(summarizeSpend([sub(99.99, 'USD', { billingCycle: 'yearly' })], 'USD', fx).yearlySpend).toBe(99.99);
  });

  it('returns zeros for no subscriptions', () => {
    expect(summarizeSpend([], 'EUR', fx)).toMatchObject({ monthlySpend: 0, yearlySpend: 0, isEstimated: false, byCurrency: [] });
  });
});

describe('loadRates', () => {
  it('uses the dated built-in table by default', () => {
    const { rates, rateTimestamp } = loadRates({});
    expect(Object.keys(rates)).toEqual(['USD', 'INR', 'EUR', 'GBP']);
    expect(Number.isNaN(Date.parse(rateTimestamp))).toBe(false);
  });

  it('reads rates and their date from the environment', () => {
    expect(loadRates({ FX_RATES: '{"inr":90,"jpy":150}', FX_RATES_DATE: '2026-02-01' })).toEqual({
      rates: { INR: 90, JPY: 150, USD: 1 }, rateTimestamp: '2026-02-01T00:00:00.000Z',
    });
  });

  it.each([
    ['broken JSON', { FX_RATES: '{', FX_RATES_DATE: '2026-02-01' }],
    ['a zero rate', { FX_RATES: '{"INR":0}', FX_RATES_DATE: '2026-02-01' }],
    ['no date', { FX_RATES: '{"INR":90}' }],
    ['no rates', { FX_RATES_DATE: '2026-02-01' }],
  ])('falls back to the built-in table for %s', (_, env) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(loadRates(env)).toEqual(loadRates({}));
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe('GET /api/analytics/overview', () => {
  const app = express();
  app.get('/overview', (req, res, next) => { req.user = { id: 'alice' }; next(); }, getOverview);

  beforeAll(startDb, 120_000);
  afterAll(stopDb);

  beforeEach(async () => {
    vi.stubEnv('FX_RATES', JSON.stringify(fx.rates));
    vi.stubEnv('FX_RATES_DATE', '2026-01-15');
    await Subscription.deleteMany({});
    const base = { userId: 'alice', billingCycle: 'monthly', renewalDate: new Date(), createdAt: new Date(2020, 0, 1) };
    await Subscription.create([
      { ...base, name: 'Netflix', amount: 830, currency: 'INR', category: 'entertainment' },
      { ...base, name: 'GitHub', amount: 10, currency: 'USD', category: 'productivity', isTrial: true },
      { ...base, name: 'Paused', amount: 5, currency: 'GBP', category: 'productivity', status: 'paused' },
      { ...base, name: 'Manga', amount: 1500, currency: 'JPY', category: 'other' },
      { ...base, name: 'Old', amount: 999, currency: 'USD', status: 'cancelled' },
      { ...base, name: 'Not mine', amount: 999, currency: 'USD', userId: 'bob' },
    ]);
  });

  it('defaults to USD and converts totals, categories and the trend', async () => {
    const { body } = await request(app).get('/overview').expect(200);
    expect(body).toMatchObject({
      displayCurrency: 'USD', isEstimated: true, rateTimestamp: fx.rateTimestamp,
      overview: { monthlySpend: 30, yearlySpend: 360, activeCount: 3, trialCount: 1 },
      categories: [
        { category: 'productivity', spend: 20, percentage: 67 },
        { category: 'entertainment', spend: 10, percentage: 33 },
      ],
    });
    expect(body.trendSeries).toHaveLength(6);
    expect(body.trendSeries.every((point) => point.amount === 30)).toBe(true);
    expect(body.byCurrency.map((entry) => entry.currency)).toEqual(['GBP', 'INR', 'JPY', 'USD']);
    expect(body.unconverted).toMatchObject([{ name: 'Manga', currency: 'JPY' }]);
    expect(body).not.toHaveProperty('converted');
  });

  it('converts into the requested currency', async () => {
    const { body } = await request(app).get('/overview?displayCurrency=inr').expect(200);
    expect(body.displayCurrency).toBe('INR');
    expect(body.overview.monthlySpend).toBe(2490);
  });

  it.each(['XYZ', 'JPY', 'constructor'])('rejects displayCurrency=%s', async (code) => {
    const { body } = await request(app).get(`/overview?displayCurrency=${code}`).expect(400);
    expect(body.message).toMatch(/USD, INR, EUR, GBP|INR/);
  });

  it('rejects a repeated displayCurrency parameter', async () => {
    await request(app).get('/overview?displayCurrency=USD&displayCurrency=INR').expect(400);
  });
});
