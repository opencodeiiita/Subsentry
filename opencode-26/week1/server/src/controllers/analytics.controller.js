import { Subscription } from '../models/Subscription.js';
import { DEFAULT_CURRENCY, SUBSCRIPTION_STATUS } from '../constants/subscription.constants.js';
import { loadRates, round, summarizeSpend } from '../services/currencyConverter.js';

/**
 * Analytics Controller
 * Handles aggregation statistics for the dashboard
 */

const MAX_CATEGORIES = 5;

function buildCategories(converted, monthlySpend) {
    const spendByCategory = new Map();
    for (const { subscription, monthly } of converted) {
        spendByCategory.set(
            subscription.category,
            (spendByCategory.get(subscription.category) ?? 0) + monthly
        );
    }

    return [...spendByCategory]
        .sort(([, a], [, b]) => b - a)
        .slice(0, MAX_CATEGORIES)
        .map(([category, spend]) => ({
            category,
            spend: round(spend),
            percentage: monthlySpend > 0 ? Math.round((spend / monthlySpend) * 100) : 0,
        }));
}

// Assumption: We track spend of current subs based on when they were created.
function buildTrend(converted, today = new Date()) {
    return Array.from({ length: 6 }, (_, index) => {
        const offset = 5 - index;
        const month = new Date(today.getFullYear(), today.getMonth() - offset, 1);
        const monthEnd = new Date(today.getFullYear(), today.getMonth() - offset + 1, 0);
        const amount = converted
            .filter(({ subscription }) => new Date(subscription.createdAt) <= monthEnd)
            .reduce((sum, { monthly }) => sum + monthly, 0);

        return {
            month: month.toLocaleString('default', { month: 'short' }),
            amount: round(amount),
        };
    });
}

export const getOverview = async (req, res) => {
    try {
        const userId = req.user.id;

        if (!userId) {
            return res.status(401).json({ message: 'Unauthorized' });
        }

        const fx = loadRates();
        const requested = req.query.displayCurrency || DEFAULT_CURRENCY;
        const displayCurrency = typeof requested === 'string' ? requested.trim().toUpperCase() : '';

        if (!Object.hasOwn(fx.rates, displayCurrency)) {
            return res.status(400).json({
                message: `Unsupported displayCurrency. Use one of: ${Object.keys(fx.rates).join(', ')}`,
            });
        }

        const subscriptions = await Subscription.find(
            { userId, status: { $ne: SUBSCRIPTION_STATUS.CANCELLED } },
            { name: 1, amount: 1, currency: 1, billingCycle: 1, category: 1, status: 1, isTrial: 1, createdAt: 1 }
        ).lean();

        const { converted, monthlySpend, yearlySpend, ...summary } =
            summarizeSpend(subscriptions, displayCurrency, fx);

        res.status(200).json({
            overview: {
                monthlySpend,
                yearlySpend,
                activeCount: subscriptions.filter((sub) => sub.status === SUBSCRIPTION_STATUS.ACTIVE).length,
                trialCount: subscriptions.filter((sub) => sub.isTrial).length,
            },
            categories: buildCategories(converted, monthlySpend),
            trendSeries: buildTrend(converted),
            ...summary,
        });

    } catch (error) {
        console.error('Analytics Error:', error);
        res.status(500).json({ message: 'Server error computing analytics' });
    }
};
