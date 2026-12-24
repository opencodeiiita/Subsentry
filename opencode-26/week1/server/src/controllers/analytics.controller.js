import { Subscription } from '../models/Subscription.js';
import {
    SUBSCRIPTION_STATUS,
    DEFAULT_CURRENCY
} from '../constants/subscription.constants.js';
import {
    convertAmount,
    getRateTableMetadata,
    normalizeCurrencyCode,
    resolveDisplayCurrency
} from '../services/currencyConverter.js';

/**
 * Analytics Controller
 * Handles aggregation statistics for the dashboard.
 *
 * Amounts are normalized to a display currency on the server using the
 * currency converter service. Raw per-currency totals are returned alongside
 * the converted totals so original amounts are never lost.
 */

const round2 = (value) => {
    if (!Number.isFinite(value)) return 0;
    return Math.round((value + Number.EPSILON) * 100) / 100;
};

const getMonthlyFactor = (billingCycle) => {
    if (billingCycle === 'yearly') return 1 / 12;
    if (billingCycle === 'weekly') return 4;
    return 1;
};

const getRequestedDisplayCurrency = (req) => {
    const queryValue = req.query?.displayCurrency;
    if (Array.isArray(queryValue)) return queryValue[0];
    if (typeof queryValue === 'string' && queryValue.trim()) return queryValue;

    // Optional user preference stored in Clerk metadata, if present.
    const claims = req.user?.claims ?? req.auth?.claims;
    return (
        claims?.publicMetadata?.displayCurrency ??
        claims?.public_metadata?.displayCurrency ??
        null
    );
};

export const getOverview = async (req, res) => {
    try {
        const userId = req.user?.id || req.auth?.userId;

        if (!userId) {
            return res.status(401).json({ message: 'Unauthorized' });
        }

        const requestedDisplayCurrency = getRequestedDisplayCurrency(req);
        const resolvedDisplay = resolveDisplayCurrency(
            requestedDisplayCurrency,
            DEFAULT_CURRENCY
        );
        const displayCurrency = resolvedDisplay.displayCurrency;
        const unsupportedCurrencies = new Set();
        if (resolvedDisplay.unsupportedCurrency) {
            unsupportedCurrencies.add(resolvedDisplay.unsupportedCurrency);
        }

        const rateMetadata = getRateTableMetadata();

        // Fetch subscriptions once and normalize in JS so each item can be
        // converted using its own currency before aggregation.
        const subscriptions = await Subscription.find(
            {
                userId,
                status: {
                    $in: [SUBSCRIPTION_STATUS.ACTIVE, SUBSCRIPTION_STATUS.PAUSED]
                }
            },
            {
                amount: 1,
                currency: 1,
                billingCycle: 1,
                category: 1,
                status: 1,
                isTrial: 1,
                createdAt: 1
            }
        ).lean();

        let monthlySpend = 0;
        let activeCount = 0;
        let trialCount = 0;
        const byCurrencyMap = new Map();
        const categoryMap = new Map();
        const normalizedSubscriptions = [];

        for (const sub of subscriptions) {
            const numericAmount = typeof sub.amount === 'number'
                ? sub.amount
                : Number(sub.amount);
            const safeAmount = Number.isFinite(numericAmount) ? numericAmount : 0;
            const monthlyFactor = getMonthlyFactor(sub.billingCycle);
            const rawMonthly = safeAmount * monthlyFactor;
            const currency = normalizeCurrencyCode(sub.currency, DEFAULT_CURRENCY);

            // Raw per-currency totals (original amounts, never converted).
            const rawCurrency = byCurrencyMap.get(currency) ?? {
                currency,
                monthlyTotal: 0,
                count: 0
            };
            rawCurrency.monthlyTotal += rawMonthly;
            rawCurrency.count += 1;
            byCurrencyMap.set(currency, rawCurrency);

            if (sub.status === SUBSCRIPTION_STATUS.ACTIVE) activeCount += 1;
            if (sub.isTrial) trialCount += 1;

            const category = sub.category || 'other';
            const categoryEntry = categoryMap.get(category) ?? {
                category,
                spend: 0
            };
            categoryMap.set(category, categoryEntry);

            const conversion = convertAmount(rawMonthly, currency, displayCurrency);
            if (!conversion.supported) {
                conversion.unsupportedCurrencies.forEach((code) =>
                    unsupportedCurrencies.add(code)
                );
                // Keep the raw amount in byCurrency but exclude it from
                // converted totals so we never sum incomparable currencies.
                continue;
            }

            const convertedMonthly = conversion.amount;
            monthlySpend += convertedMonthly;
            categoryEntry.spend += convertedMonthly;

            normalizedSubscriptions.push({
                monthlyAmount: convertedMonthly,
                createdAt: sub.createdAt
            });
        }

        const byCurrency = [...byCurrencyMap.values()]
            .map((entry) => ({
                currency: entry.currency,
                monthlyTotal: round2(entry.monthlyTotal),
                yearlyTotal: round2(entry.monthlyTotal * 12),
                count: entry.count
            }))
            .sort((a, b) => a.currency.localeCompare(b.currency));

        const roundedMonthlySpend = round2(monthlySpend);
        const overview = {
            monthlySpend: roundedMonthlySpend,
            yearlySpend: round2(roundedMonthlySpend * 12),
            activeCount,
            trialCount
        };

        const categories = [...categoryMap.values()]
            .map((cat) => {
                const spend = round2(cat.spend);
                return {
                    category: cat.category,
                    spend,
                    percentage:
                        roundedMonthlySpend > 0
                            ? Math.round((spend / roundedMonthlySpend) * 100)
                            : 0
                };
            })
            .sort((a, b) => b.spend - a.spend)
            .slice(0, 5);

        // Trend Series (Last 6 Months)
        // Assumption: We track spend of currently active/paused subs based on when they were created.
        const trendSeries = [];
        const today = new Date();

        for (let i = 5; i >= 0; i--) {
            const date = new Date(today.getFullYear(), today.getMonth() - i, 1);
            const monthName = date.toLocaleString('default', { month: 'short' });
            const cutoff = new Date(
                today.getFullYear(),
                today.getMonth() - i + 1,
                0
            );

            const monthSpend = normalizedSubscriptions.reduce((total, sub) => {
                if (new Date(sub.createdAt) <= cutoff) {
                    return total + sub.monthlyAmount;
                }
                return total;
            }, 0);

            trendSeries.push({
                month: monthName,
                amount: round2(monthSpend)
            });
        }

        const hasMixedCurrencies = byCurrency.length > 1;
        const metadata = {
            displayCurrency,
            rateTimestamp: rateMetadata.rateTimestamp,
            isEstimated: rateMetadata.isEstimated,
            hasMixedCurrencies,
            unsupportedCurrencies: [...unsupportedCurrencies].sort()
        };

        res.status(200).json({
            overview,
            categories,
            trendSeries,
            byCurrency,
            ...metadata,
            conversion: {
                ...metadata,
                requestedDisplayCurrency:
                    resolvedDisplay.requestedCurrency ?? null,
                fallbackUsed: resolvedDisplay.fallbackUsed,
                source: rateMetadata.source
            }
        });
    } catch (error) {
        console.error('Analytics Error:', error);
        res.status(500).json({ message: 'Server error computing analytics' });
    }
};
