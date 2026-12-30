import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    STATIC_FX_RATE_TIMESTAMP,
    STATIC_USD_RATES,
    clearFxCache,
    convertCurrencyAmount,
    getFxRateSnapshot,
} from '../src/services/currencyConverter.js';
import { getOverview } from '../src/controllers/analytics.controller.js';
import { Subscription } from '../src/models/Subscription.js';

function createMockRes() {
    return {
        statusCode: 200,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        },
    };
}

function mockSubscriptionFind(records) {
    return vi.spyOn(Subscription, 'find').mockReturnValue({
        lean: vi.fn().mockResolvedValue(records),
    });
}

describe('currencyConverter service', () => {
    beforeEach(() => {
        clearFxCache();
        vi.restoreAllMocks();
    });

    it('converts INR, EUR, GBP, and USD accurately without mixing raw numbers', () => {
        const inrToUsd = convertCurrencyAmount(830, 'INR', 'USD', STATIC_USD_RATES);
        const eurToUsd = convertCurrencyAmount(9.2, 'EUR', 'USD', STATIC_USD_RATES);
        const gbpToUsd = convertCurrencyAmount(7.8, 'GBP', 'USD', STATIC_USD_RATES);
        const usdToUsd = convertCurrencyAmount(10, 'USD', 'USD', STATIC_USD_RATES);

        expect(inrToUsd.isSupported).toBe(true);
        expect(inrToUsd.converted).toBe(true);
        expect(inrToUsd.amount).toBeCloseTo(10, 6);
        expect(eurToUsd.amount).toBeCloseTo(10, 6);
        expect(gbpToUsd.amount).toBeCloseTo(10, 6);
        expect(usdToUsd.converted).toBe(false);
        expect(usdToUsd.amount).toBe(10);

        const combinedUsd =
            inrToUsd.amount + eurToUsd.amount + gbpToUsd.amount + usdToUsd.amount;
        expect(combinedUsd).toBeCloseTo(40, 6);
    });

    it('flags unknown or unsupported currencies instead of producing NaN', () => {
        const unknown = convertCurrencyAmount(500, 'XYZ', 'USD', STATIC_USD_RATES);
        expect(unknown.isSupported).toBe(false);
        expect(unknown.amount).toBeNull();
        expect(unknown.reason).toBe('UNSUPPORTED_CURRENCY');
        expect(Number.isNaN(unknown.rawAmount)).toBe(false);

        const badAmount = convertCurrencyAmount(Number.NaN, 'USD', 'INR', STATIC_USD_RATES);
        expect(badAmount.isSupported).toBe(false);
        expect(badAmount.amount).toBeNull();
        expect(badAmount.reason).toBe('INVALID_AMOUNT');
    });

    it('caches live FX responses when enabled and falls back cleanly on network errors', async () => {
        const fetcher = vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({
                time_last_update_utc: '2026-12-24T00:00:00.000Z',
                rates: { USD: 1, INR: 85, EUR: 0.9 },
            }),
        });

        const first = await getFxRateSnapshot({ fetchLive: true, fetcher, now: 1_000 });
        const second = await getFxRateSnapshot({ fetchLive: true, fetcher, now: 2_000 });

        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(first.rateSource).toBe('live-cache');
        expect(first.rates.INR).toBe(85);
        expect(second.rateTimestamp).toBe('2026-12-24T00:00:00.000Z');

        clearFxCache();
        const failingFetcher = vi.fn().mockRejectedValue(new Error('Network down'));
        const fallback = await getFxRateSnapshot({
            fetchLive: true,
            fetcher: failingFetcher,
            now: 3_000,
        });
        expect(fallback.rateSource).toBe('static-fallback');
        expect(fallback.rateTimestamp).toBe(STATIC_FX_RATE_TIMESTAMP);
        expect(fallback.rates.INR).toBe(STATIC_USD_RATES.INR);
    });
});

describe('GET /api/analytics/overview currency normalization', () => {
    beforeEach(() => {
        clearFxCache();
        vi.restoreAllMocks();
    });

    it('normalizes mixed USD, INR, EUR, and GBP subscriptions into displayCurrency and preserves byCurrency', async () => {
        mockSubscriptionFind([
            {
                _id: 's1',
                name: 'Cloud Host',
                amount: 10,
                currency: 'USD',
                billingCycle: 'monthly',
                category: 'productivity',
                status: 'active',
                isTrial: false,
                createdAt: new Date('2026-01-01'),
            },
            {
                _id: 's2',
                name: 'Music India',
                amount: 830,
                currency: 'INR',
                billingCycle: 'monthly',
                category: 'music',
                status: 'active',
                isTrial: false,
                createdAt: new Date('2026-01-01'),
            },
            {
                _id: 's3',
                name: 'Euro News',
                amount: 110.4,
                currency: 'EUR',
                billingCycle: 'yearly', // 9.20 EUR/mo -> 10 USD/mo
                category: 'education',
                status: 'active',
                isTrial: true,
                createdAt: new Date('2026-01-01'),
            },
            {
                _id: 's4',
                name: 'UK Stream',
                amount: 7.8,
                currency: 'GBP',
                billingCycle: 'monthly', // 10 USD/mo
                category: 'entertainment',
                status: 'paused',
                isTrial: false,
                createdAt: new Date('2026-01-01'),
            },
        ]);

        const req = { user: { id: 'user_1' }, query: { displayCurrency: 'USD' } };
        const res = createMockRes();
        await getOverview(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body.displayCurrency).toBe('USD');
        expect(res.body.isEstimated).toBe(true);
        expect(res.body.hasMixedCurrencies).toBe(true);
        expect(res.body.rateTimestamp).toBe(STATIC_FX_RATE_TIMESTAMP);

        // ₹830 + $10 + €9.20/mo + £7.80/mo = $40.00/mo (never $958.20 raw sum)
        expect(res.body.overview).toEqual({
            monthlySpend: 40,
            yearlySpend: 480,
            activeCount: 3,
            trialCount: 1,
        });

        expect(res.body.byCurrency).toEqual(
            expect.arrayContaining([
                { currency: 'USD', monthlyTotal: 10, yearlyTotal: 120, count: 1, isSupported: true },
                { currency: 'INR', monthlyTotal: 830, yearlyTotal: 9960, count: 1, isSupported: true },
                { currency: 'EUR', monthlyTotal: 9.2, yearlyTotal: 110.4, count: 1, isSupported: true },
                { currency: 'GBP', monthlyTotal: 7.8, yearlyTotal: 93.6, count: 1, isSupported: true },
            ])
        );
        expect(res.body.trendSeries.every((p) => p.amount === 40)).toBe(true);
    });

    it('marks isEstimated false when all subscriptions match the target displayCurrency', async () => {
        mockSubscriptionFind([
            {
                _id: 's1',
                name: 'Local Plan',
                amount: 499,
                currency: 'INR',
                billingCycle: 'monthly',
                category: 'music',
                status: 'active',
                isTrial: false,
                createdAt: new Date('2026-01-01'),
            },
        ]);

        const req = { user: { id: 'user_1' }, query: { displayCurrency: 'inr' } };
        const res = createMockRes();
        await getOverview(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body.displayCurrency).toBe('INR');
        expect(res.body.isEstimated).toBe(false);
        expect(res.body.hasMixedCurrencies).toBe(false);
        expect(res.body.overview).toEqual({
            monthlySpend: 499,
            yearlySpend: 5988,
            activeCount: 1,
            trialCount: 0,
        });
    });

    it('flags unknown subscription currencies and unsupported displayCurrency without producing NaN', async () => {
        mockSubscriptionFind([
            {
                _id: 's1',
                name: 'Valid USD',
                amount: 15,
                currency: 'USD',
                billingCycle: 'monthly',
                category: 'other',
                status: 'active',
                isTrial: false,
                createdAt: new Date('2026-01-01'),
            },
            {
                _id: 's2',
                name: 'Unknown Token',
                amount: 250,
                currency: 'XYZ',
                billingCycle: 'monthly',
                category: 'other',
                status: 'active',
                isTrial: false,
                createdAt: new Date('2026-01-01'),
            },
        ]);

        const req = { user: { id: 'user_1' }, query: { displayCurrency: 'ZZZ' } };
        const res = createMockRes();
        await getOverview(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body.displayCurrency).toBe('USD');
        expect(res.body.overview.monthlySpend).toBe(15);
        expect(Number.isNaN(res.body.overview.monthlySpend)).toBe(false);
        expect(res.body.unsupportedCurrencies).toEqual(
            expect.arrayContaining(['ZZZ', 'XYZ'])
        );
        expect(res.body.flaggedItems).toEqual([
            {
                id: 's2',
                name: 'Unknown Token',
                amount: 250,
                currency: 'XYZ',
                reason: 'UNSUPPORTED_CURRENCY',
            },
        ]);
        expect(res.body.byCurrency).toEqual(
            expect.arrayContaining([
                { currency: 'XYZ', monthlyTotal: 250, yearlyTotal: 3000, count: 1, isSupported: false },
            ])
        );
    });
});
