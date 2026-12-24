import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ find: vi.fn() }));

vi.mock('../src/models/Subscription.js', () => ({
    Subscription: { find: mocks.find },
}));

import {
    convertAmount,
    DEFAULT_RATE_TIMESTAMP,
    getExchangeRate,
    getRateTableMetadata,
    resolveDisplayCurrency,
} from '../src/services/currencyConverter.js';
import { getOverview } from '../src/controllers/analytics.controller.js';

const created = new Date('2020-01-01');

function mockSubscriptions(rows) {
    mocks.find.mockReturnValue({
        lean: async () => rows,
    });
}

function createResponse() {
    const res = { statusCode: null, body: null };
    res.status = (code) => {
        res.statusCode = code;
        return res;
    };
    res.json = (payload) => {
        res.body = payload;
        return res;
    };
    return res;
}

async function fetchOverview(query = {}) {
    mockSubscriptions(currentRows);
    const res = createResponse();
    await getOverview({ user: { id: 'user_1' }, auth: {}, query }, res);
    return res;
}

let currentRows = [];

beforeEach(() => {
    mocks.find.mockReset();
    currentRows = [];
});

afterEach(() => {
    vi.unstubAllEnvs();
});

describe('currencyConverter', () => {
    it('converts USD, INR, EUR and GBP using cross rates', () => {
        expect(convertAmount(830, 'INR', 'USD').amount).toBeCloseTo(10, 6);
        expect(convertAmount(92, 'EUR', 'USD').amount).toBeCloseTo(100, 6);
        expect(convertAmount(78, 'GBP', 'USD').amount).toBeCloseTo(100, 6);
        expect(convertAmount(10, 'USD', 'INR').amount).toBeCloseTo(830, 6);
        expect(convertAmount(10, 'USD', 'EUR').amount).toBeCloseTo(9.2, 6);
        expect(convertAmount(10, 'USD', 'GBP').amount).toBeCloseTo(7.8, 6);
        expect(convertAmount(92, 'EUR', 'GBP').amount).toBeCloseTo(78, 6);
    });

    it('returns dated metadata and flags static rates as estimated', () => {
        const result = convertAmount(10, 'USD', 'INR');
        expect(result.supported).toBe(true);
        expect(result.unsupported).toBe(false);
        expect(result.rateTimestamp).toBe(DEFAULT_RATE_TIMESTAMP);
        expect(result.isEstimated).toBe(true);
        expect(Number.isFinite(result.amount)).toBe(true);

        const metadata = getRateTableMetadata();
        expect(metadata.rateTimestamp).toBe(DEFAULT_RATE_TIMESTAMP);
        expect(metadata.isEstimated).toBe(true);
        expect(metadata.supportedCurrencies).toEqual(
            expect.arrayContaining(['USD', 'INR', 'EUR', 'GBP'])
        );
    });

    it('flags unknown/unsupported currencies without producing NaN', () => {
        const quote = getExchangeRate('XYZ', 'USD');
        expect(quote.supported).toBe(false);
        expect(quote.rate).toBeNull();
        expect(quote.unsupportedCurrencies).toEqual(['XYZ']);

        const result = convertAmount(50, 'XYZ', 'USD');
        expect(result.amount).toBe(0);
        expect(Number.isNaN(result.amount)).toBe(false);
        expect(result.supported).toBe(false);
        expect(result.unsupported).toBe(true);
        expect(result.unsupportedCurrency).toBe('XYZ');

        const invalidAmount = convertAmount(Number.NaN, 'USD', 'INR');
        expect(invalidAmount.amount).toBe(0);
        expect(invalidAmount.originalAmount).toBe(0);
        expect(Number.isNaN(invalidAmount.amount)).toBe(false);
    });

    it('falls back to USD for an unsupported display currency', () => {
        const resolved = resolveDisplayCurrency('XYZ');
        expect(resolved.displayCurrency).toBe('USD');
        expect(resolved.fallbackUsed).toBe(true);
        expect(resolved.unsupportedCurrency).toBe('XYZ');
    });

    it('supports a configurable dated rate table from environment', () => {
        vi.stubEnv(
            'FX_RATES_JSON',
            JSON.stringify({ USD: 1, INR: 80, EUR: 0.9 })
        );
        vi.stubEnv('FX_RATES_TIMESTAMP', '2027-01-01T00:00:00.000Z');

        expect(convertAmount(800, 'INR', 'USD').amount).toBeCloseTo(10, 6);
        expect(convertAmount(10, 'USD', 'INR').amount).toBeCloseTo(800, 6);
        const metadata = getRateTableMetadata();
        expect(metadata.rateTimestamp).toBe('2027-01-01T00:00:00.000Z');
        expect(metadata.isEstimated).toBe(true);
        expect(metadata.source).toBe('configured-static');
    });
});

describe('analytics overview multi-currency normalization', () => {
    it('normalizes mixed USD/INR/EUR/GBP totals into the display currency', async () => {
        currentRows = [
            {
                amount: 10,
                currency: 'USD',
                billingCycle: 'monthly',
                category: 'productivity',
                status: 'active',
                isTrial: false,
                createdAt: created,
            },
            {
                amount: 830,
                currency: 'INR',
                billingCycle: 'monthly',
                category: 'education',
                status: 'active',
                isTrial: false,
                createdAt: created,
            },
            {
                amount: 1104,
                currency: 'EUR',
                billingCycle: 'yearly',
                category: 'entertainment',
                status: 'active',
                isTrial: false,
                createdAt: created,
            },
            {
                amount: 78,
                currency: 'GBP',
                billingCycle: 'monthly',
                category: 'productivity',
                status: 'active',
                isTrial: false,
                createdAt: created,
            },
        ];

        const expected = {
            USD: { monthly: 220, yearly: 2640 },
            INR: { monthly: 18260, yearly: 219120 },
            EUR: { monthly: 202.4, yearly: 2428.8 },
            GBP: { monthly: 171.6, yearly: 2059.2 },
        };

        for (const [displayCurrency, totals] of Object.entries(expected)) {
            const { statusCode, body } = await fetchOverview({ displayCurrency });
            expect(statusCode).toBe(200);
            expect(body.displayCurrency).toBe(displayCurrency);
            expect(body.overview.monthlySpend).toBeCloseTo(totals.monthly, 2);
            expect(body.overview.yearlySpend).toBeCloseTo(totals.yearly, 2);
            expect(body.overview.monthlySpend).not.toBeCloseTo(840, 0);
            expect(body.overview.activeCount).toBe(4);
            expect(body.overview.trialCount).toBe(0);
            expect(body.rateTimestamp).toBe(DEFAULT_RATE_TIMESTAMP);
            expect(body.isEstimated).toBe(true);
            expect(body.hasMixedCurrencies).toBe(true);
            expect(body.unsupportedCurrencies).toEqual([]);
            expect(body.conversion).toMatchObject({
                displayCurrency,
                rateTimestamp: DEFAULT_RATE_TIMESTAMP,
                isEstimated: true,
                hasMixedCurrencies: true,
            });
            expect(body.trendSeries.map((point) => point.amount)).toEqual([
                totals.monthly,
                totals.monthly,
                totals.monthly,
                totals.monthly,
                totals.monthly,
                totals.monthly,
            ]);
        }

        const { body } = await fetchOverview({ displayCurrency: 'USD' });
        expect(body.byCurrency).toEqual([
            { currency: 'EUR', monthlyTotal: 92, yearlyTotal: 1104, count: 1 },
            { currency: 'GBP', monthlyTotal: 78, yearlyTotal: 936, count: 1 },
            { currency: 'INR', monthlyTotal: 830, yearlyTotal: 9960, count: 1 },
            { currency: 'USD', monthlyTotal: 10, yearlyTotal: 120, count: 1 },
        ]);
        expect(body.categories).toEqual([
            expect.objectContaining({ category: 'productivity', spend: 110 }),
            expect.objectContaining({ category: 'entertainment', spend: 100 }),
            expect.objectContaining({ category: 'education', spend: 10 }),
        ]);
    });

    it('excludes unsupported subscription currencies from converted totals but keeps raw totals', async () => {
        currentRows = [
            {
                amount: 10,
                currency: 'USD',
                billingCycle: 'monthly',
                category: 'productivity',
                status: 'active',
                isTrial: false,
                createdAt: created,
            },
            {
                amount: 50,
                currency: 'XYZ',
                billingCycle: 'monthly',
                category: 'other',
                status: 'active',
                isTrial: false,
                createdAt: created,
            },
        ];

        const { statusCode, body } = await fetchOverview();
        expect(statusCode).toBe(200);
        expect(body.displayCurrency).toBe('USD');
        expect(body.overview.monthlySpend).toBe(10);
        expect(body.overview.yearlySpend).toBe(120);
        expect(Number.isFinite(body.overview.monthlySpend)).toBe(true);
        expect(body.byCurrency).toEqual([
            { currency: 'USD', monthlyTotal: 10, yearlyTotal: 120, count: 1 },
            { currency: 'XYZ', monthlyTotal: 50, yearlyTotal: 600, count: 1 },
        ]);
        expect(body.unsupportedCurrencies).toEqual(['XYZ']);
        expect(body.hasMixedCurrencies).toBe(true);
        expect(body.isEstimated).toBe(true);
        expect(body.trendSeries.every((point) => Number.isFinite(point.amount))).toBe(true);
        expect(body.trendSeries[0].amount).toBe(10);
    });

    it('handles an unsupported displayCurrency query without NaN', async () => {
        currentRows = [
            {
                amount: 10,
                currency: 'USD',
                billingCycle: 'monthly',
                category: 'productivity',
                status: 'active',
                isTrial: false,
                createdAt: created,
            },
        ];

        const { body } = await fetchOverview({ displayCurrency: 'XYZ' });
        expect(body.displayCurrency).toBe('USD');
        expect(body.overview.monthlySpend).toBe(10);
        expect(body.unsupportedCurrencies).toEqual(['XYZ']);
        expect(body.conversion.requestedDisplayCurrency).toBe('XYZ');
        expect(body.conversion.fallbackUsed).toBe(true);
    });
});
