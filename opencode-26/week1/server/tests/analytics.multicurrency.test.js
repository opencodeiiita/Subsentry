import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import app from '../src/app.js';
import { getOverview as getOverviewController } from '../src/controllers/analytics.controller.js';
import { Subscription } from '../src/models/Subscription.js';
import {
  clearFxCache,
  convertAmount,
  DEFAULT_FX_RATES,
  getFxRateSnapshot,
  resolveDisplayCurrency,
  toMonthlyAmount,
} from '../src/services/currencyConverter.js';
import { startDb, stopDb } from './helpers/testDb.js';

const endpoint = '/api/analytics/overview';
let token;
let jwtKey;

async function createTestSession(subject = 'alice') {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  jwtKey = await exportSPKI(publicKey);
  token = await new SignJWT({ azp: 'http://localhost:3000' })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
    .setIssuer('https://clerk.example.com')
    .setSubject(subject)
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(privateKey);
}

const createSub = (fields = {}) =>
  Subscription.create({
    userId: 'alice',
    name: 'Plan',
    amount: 10,
    currency: 'USD',
    billingCycle: 'monthly',
    category: 'entertainment',
    status: 'active',
    renewalDate: new Date('2028-03-01T00:00:00Z'),
    ...fields,
  });

describe('currencyConverter unit tests', () => {
  afterEach(() => {
    clearFxCache();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('converts INR, EUR, and GBP into USD accurately without raw summing', () => {
    const inrToUsd = convertAmount(830, 'INR', 'USD', DEFAULT_FX_RATES);
    expect(inrToUsd.amount).toBeCloseTo(10, 5);
    expect(inrToUsd.converted).toBe(true);
    expect(inrToUsd.isEstimated).toBe(true);
    expect(inrToUsd.isUnsupported).toBe(false);

    const usdSame = convertAmount(10, 'USD', 'USD', DEFAULT_FX_RATES);
    expect(usdSame.amount).toBe(10);
    expect(usdSame.converted).toBe(false);
    expect(usdSame.isEstimated).toBe(false);

    // ₹830 + $10 must equal $20, never $840
    expect(inrToUsd.amount + usdSame.amount).toBeCloseTo(20, 5);

    const eurToUsd = convertAmount(9.2, 'EUR', 'USD', DEFAULT_FX_RATES);
    expect(eurToUsd.amount).toBeCloseTo(10, 5);

    const gbpToUsd = convertAmount(7.8, 'GBP', 'USD', DEFAULT_FX_RATES);
    expect(gbpToUsd.amount).toBeCloseTo(10, 5);
  });

  it('handles unknown or unsupported currency codes gracefully without NaN', () => {
    const unknown = convertAmount(500, 'XYZ', 'USD', DEFAULT_FX_RATES);
    expect(unknown.isUnsupported).toBe(true);
    expect(unknown.isEstimated).toBe(true);
    expect(unknown.amount).toBe(0);
    expect(Number.isNaN(unknown.amount)).toBe(false);
    expect(unknown.originalCurrency).toBe('XYZ');
    expect(unknown.rate).toBeNull();

    const invalidAmt = convertAmount(Number.NaN, 'USD', 'USD', DEFAULT_FX_RATES);
    expect(invalidAmt.isUnsupported).toBe(true);
    expect(invalidAmt.amount).toBe(0);
    expect(Number.isNaN(invalidAmt.amount)).toBe(false);
  });

  it('resolves displayCurrency and falls back cleanly to USD when unsupported', () => {
    expect(resolveDisplayCurrency(undefined, DEFAULT_FX_RATES)).toEqual({
      displayCurrency: 'USD',
      requestedCurrency: null,
      isFallback: false,
    });
    expect(resolveDisplayCurrency(' inr ', DEFAULT_FX_RATES)).toEqual({
      displayCurrency: 'INR',
      requestedCurrency: 'INR',
      isFallback: false,
    });
    expect(resolveDisplayCurrency('BTC', DEFAULT_FX_RATES)).toEqual({
      displayCurrency: 'USD',
      requestedCurrency: 'BTC',
      isFallback: true,
    });
  });

  it('normalizes billing cycles safely to monthly amounts', () => {
    expect(toMonthlyAmount(120, 'yearly')).toBe(10);
    expect(toMonthlyAmount(5, 'weekly')).toBe(20);
    expect(toMonthlyAmount(15, 'monthly')).toBe(15);
    expect(toMonthlyAmount('not-a-number', 'monthly')).toBe(0);
  });

  it('supports configurable static FX rates via env and cached live provider with static fallback', async () => {
    vi.stubEnv('FX_RATES_JSON', JSON.stringify({ INR: 80, CHF: 0.9 }));
    vi.stubEnv('FX_RATE_TIMESTAMP', '2026-12-22T12:00:00Z');
    const staticSnap = await getFxRateSnapshot();
    expect(staticSnap.rateSource).toBe('static');
    expect(staticSnap.rates.INR).toBe(80);
    expect(staticSnap.rates.CHF).toBe(0.9);
    expect(staticSnap.rateTimestamp).toBe('2026-12-22T12:00:00.000Z');

    vi.stubEnv('FX_API_URL', 'https://fx.example.test/latest');
    const mockFetch = vi.fn().mockResolvedValueOnce(
      Response.json({
        rates: { USD: 1, INR: 84, EUR: 0.9 },
        date: '2026-12-23T00:00:00Z',
      })
    );
    const liveSnap = await getFxRateSnapshot({ fetchImpl: mockFetch, now: 1000 });
    expect(liveSnap.rateSource).toBe('live');
    expect(liveSnap.rates.INR).toBe(84);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Cached within TTL
    const cachedSnap = await getFxRateSnapshot({ fetchImpl: mockFetch, now: 2000 });
    expect(cachedSnap.rateSource).toBe('live');
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Falls back cleanly on live fetch failure after cache clear
    clearFxCache();
    const failingFetch = vi.fn().mockRejectedValueOnce(new Error('network down'));
    const fallbackSnap = await getFxRateSnapshot({ fetchImpl: failingFetch, now: 3000 });
    expect(fallbackSnap.rateSource).toBe('static');
    expect(fallbackSnap.rates.INR).toBe(80);
  });
});

describe('getOverview controller unit tests', () => {
  afterEach(() => {
    clearFxCache();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const mockRes = () => ({
    statusCode: 200,
    payload: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.payload = body;
      return this;
    },
  });

  it('normalizes mixed USD/INR/EUR/GBP + flags unknown currency without NaN', async () => {
    const now = new Date();
    const docs = [
      { _id: '1', name: 'Netflix', amount: 10, currency: 'USD', billingCycle: 'monthly', category: 'entertainment', status: 'active', isTrial: false, createdAt: now },
      { _id: '2', name: 'Hotstar', amount: 830, currency: 'INR', billingCycle: 'monthly', category: 'entertainment', status: 'active', isTrial: false, createdAt: now },
      { _id: '3', name: 'Notion', amount: 110.4, currency: 'EUR', billingCycle: 'yearly', category: 'productivity', status: 'active', isTrial: true, createdAt: now },
      { _id: '4', name: 'Gym', amount: 1.95, currency: 'GBP', billingCycle: 'weekly', category: 'health', status: 'paused', isTrial: false, createdAt: now },
      { _id: '5', name: 'Mystery', amount: 500, currency: 'XYZ', billingCycle: 'monthly', category: 'other', status: 'active', isTrial: false, createdAt: now },
    ];
    vi.spyOn(Subscription, 'find').mockReturnValue({ lean: async () => docs });

    const res = mockRes();
    await getOverviewController({ user: { id: 'alice' }, query: { displayCurrency: 'USD' } }, res);

    expect(res.statusCode).toBe(200);
    expect(res.payload.displayCurrency).toBe('USD');
    expect(res.payload.isEstimated).toBe(true);
    expect(res.payload.hasMixedCurrencies).toBe(true);
    expect(res.payload.overview.monthlySpend).toBe(40);
    expect(res.payload.overview.yearlySpend).toBe(480);
    expect(res.payload.overview.activeCount).toBe(4);
    expect(res.payload.overview.trialCount).toBe(1);
    expect(res.payload.unsupportedCurrencies).toEqual(['XYZ']);
    expect(res.payload.unsupportedSubscriptions).toHaveLength(1);
    expect(res.payload.byCurrency).toEqual(
      expect.arrayContaining([
        { currency: 'USD', monthlyTotal: 10, yearlyTotal: 120, count: 1, isSupported: true },
        { currency: 'INR', monthlyTotal: 830, yearlyTotal: 9960, count: 1, isSupported: true },
        { currency: 'EUR', monthlyTotal: 9.2, yearlyTotal: 110.4, count: 1, isSupported: true },
        { currency: 'GBP', monthlyTotal: 7.8, yearlyTotal: 93.6, count: 1, isSupported: true },
        { currency: 'XYZ', monthlyTotal: 500, yearlyTotal: 6000, count: 1, isSupported: false },
      ])
    );
  });

  it('marks isEstimated false when all subscriptions are natively in displayCurrency', async () => {
    const now = new Date();
    const docs = [
      { _id: '1', name: 'Plan A', amount: 499, currency: 'INR', billingCycle: 'monthly', category: 'music', status: 'active', isTrial: false, createdAt: now },
      { _id: '2', name: 'Plan B', amount: 301, currency: 'INR', billingCycle: 'monthly', category: 'entertainment', status: 'active', isTrial: false, createdAt: now },
    ];
    vi.spyOn(Subscription, 'find').mockReturnValue({ lean: async () => docs });

    const res = mockRes();
    await getOverviewController({ user: { id: 'alice' }, query: { displayCurrency: 'INR' } }, res);

    expect(res.statusCode).toBe(200);
    expect(res.payload.displayCurrency).toBe('INR');
    expect(res.payload.isEstimated).toBe(false);
    expect(res.payload.hasMixedCurrencies).toBe(false);
    expect(res.payload.overview.monthlySpend).toBe(800);
    expect(res.payload.overview.yearlySpend).toBe(9600);
  });
});

describe('GET /api/analytics/overview multi-currency integration', () => {
  beforeAll(async () => {
    await startDb();
    await createTestSession('alice');
  }, 120_000);

  beforeEach(async () => {
    await Subscription.deleteMany({});
    clearFxCache();
    vi.stubEnv('CLERK_JWT_KEY', jwtKey);
    vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  afterAll(stopDb);

  const getOverview = (query = {}) =>
    request(app).get(endpoint).query(query).auth(token, { type: 'bearer' });

  it('normalizes mixed USD, INR, EUR, and GBP subscriptions into requested displayCurrency and preserves byCurrency', async () => {
    // Each equals $10/month in USD under DEFAULT_FX_RATES (USD:1, INR:83, EUR:0.92, GBP:0.78)
    await createSub({ name: 'Netflix US', amount: 10, currency: 'USD', billingCycle: 'monthly', category: 'entertainment' });
    await createSub({ name: 'Hotstar IN', amount: 830, currency: 'INR', billingCycle: 'monthly', category: 'entertainment' });
    await createSub({ name: 'Notion EU', amount: 110.4, currency: 'EUR', billingCycle: 'yearly', category: 'productivity' }); // 9.2 EUR/mo = $10
    await createSub({ name: 'Gym UK', amount: 1.95, currency: 'GBP', billingCycle: 'weekly', category: 'health' }); // 7.8 GBP/mo = $10
    await createSub({ name: 'Cancelled Plan', amount: 999, currency: 'USD', status: 'cancelled' });

    const usdRes = await getOverview({ displayCurrency: 'USD' }).expect(200);
    expect(usdRes.body.displayCurrency).toBe('USD');
    expect(usdRes.body.isEstimated).toBe(true);
    expect(usdRes.body.hasMixedCurrencies).toBe(true);
    expect(usdRes.body.rateTimestamp).toBeTruthy();
    expect(usdRes.body.unsupportedCurrencies).toEqual([]);

    // Total must be $40/mo ($480/yr), NEVER raw sum (~851.15)
    expect(usdRes.body.overview).toEqual({
      monthlySpend: 40,
      yearlySpend: 480,
      activeCount: 4,
      trialCount: 0,
    });

    // Categories normalized accurately: entertainment = $20 (50%), productivity = $10 (25%), health = $10 (25%)
    expect(usdRes.body.categories).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ category: 'entertainment', spend: 20, percentage: 50 }),
        expect.objectContaining({ category: 'productivity', spend: 10, percentage: 25 }),
        expect.objectContaining({ category: 'health', spend: 10, percentage: 25 }),
      ])
    );

    // Raw per-currency totals preserved without conversion loss
    expect(usdRes.body.byCurrency).toEqual(
      expect.arrayContaining([
        { currency: 'USD', monthlyTotal: 10, yearlyTotal: 120, count: 1, isSupported: true },
        { currency: 'INR', monthlyTotal: 830, yearlyTotal: 9960, count: 1, isSupported: true },
        { currency: 'EUR', monthlyTotal: 9.2, yearlyTotal: 110.4, count: 1, isSupported: true },
        { currency: 'GBP', monthlyTotal: 7.8, yearlyTotal: 93.6, count: 1, isSupported: true },
      ])
    );

    // Latest trend point equals normalized monthly total ($40)
    const latestTrend = usdRes.body.trendSeries[usdRes.body.trendSeries.length - 1];
    expect(latestTrend.amount).toBe(40);

    // Requesting in INR normalizes everything cleanly to ₹3,320/mo (40 * 83)
    const inrRes = await getOverview({ displayCurrency: 'INR' }).expect(200);
    expect(inrRes.body.displayCurrency).toBe('INR');
    expect(inrRes.body.overview.monthlySpend).toBe(3320);
    expect(inrRes.body.overview.yearlySpend).toBe(39840);
    expect(inrRes.body.isEstimated).toBe(true);
  });

  it('marks isEstimated false when all subscriptions match displayCurrency natively', async () => {
    await createSub({ name: 'Local Plan A', amount: 499, currency: 'INR', category: 'music' });
    await createSub({ name: 'Local Plan B', amount: 301, currency: 'INR', category: 'entertainment' });

    const inrRes = await getOverview({ displayCurrency: 'INR' }).expect(200);
    expect(inrRes.body.displayCurrency).toBe('INR');
    expect(inrRes.body.isEstimated).toBe(false);
    expect(inrRes.body.hasMixedCurrencies).toBe(false);
    expect(inrRes.body.overview.monthlySpend).toBe(800);
    expect(inrRes.body.overview.yearlySpend).toBe(9600);
    expect(inrRes.body.byCurrency).toEqual([
      { currency: 'INR', monthlyTotal: 800, yearlyTotal: 9600, count: 2, isSupported: true },
    ]);
  });

  it('flags unknown subscription currencies gracefully without producing NaN or corrupting totals', async () => {
    await createSub({ name: 'Valid USD', amount: 10, currency: 'USD', category: 'productivity' });
    await createSub({ name: 'Valid INR', amount: 830, currency: 'INR', category: 'entertainment' });
    await createSub({ name: 'Mystery Plan', amount: 500, currency: 'XYZ', category: 'other' });

    const res = await getOverview({ displayCurrency: 'USD' }).expect(200);
    expect(res.body.overview.monthlySpend).toBe(20);
    expect(Number.isNaN(res.body.overview.monthlySpend)).toBe(false);
    expect(res.body.isEstimated).toBe(true);
    expect(res.body.unsupportedCurrencies).toEqual(['XYZ']);
    expect(res.body.unsupportedSubscriptions).toHaveLength(1);
    expect(res.body.unsupportedSubscriptions[0]).toMatchObject({
      name: 'Mystery Plan',
      currency: 'XYZ',
      amount: 500,
    });
    expect(res.body.byCurrency).toEqual(
      expect.arrayContaining([
        { currency: 'XYZ', monthlyTotal: 500, yearlyTotal: 6000, count: 1, isSupported: false },
      ])
    );
  });

  it('falls back to USD cleanly when an unsupported displayCurrency query param is requested', async () => {
    await createSub({ name: 'Netflix', amount: 15, currency: 'USD' });

    const res = await getOverview({ displayCurrency: 'DOGE' }).expect(200);
    expect(res.body.displayCurrency).toBe('USD');
    expect(res.body.displayCurrencyFallback).toBe(true);
    expect(res.body.requestedDisplayCurrency).toBe('DOGE');
    expect(res.body.overview.monthlySpend).toBe(15);
  });

  it('returns clean zeroed analytics when user has no subscriptions', async () => {
    const res = await getOverview({ displayCurrency: 'EUR' }).expect(200);
    expect(res.body.displayCurrency).toBe('EUR');
    expect(res.body.isEstimated).toBe(false);
    expect(res.body.hasMixedCurrencies).toBe(false);
    expect(res.body.overview.monthlySpend).toBe(0);
    expect(res.body.overview.yearlySpend).toBe(0);
    expect(res.body.byCurrency).toEqual([]);
    expect(res.body.categories).toEqual([]);
    expect(res.body.trendSeries).toHaveLength(6);
  });
});
