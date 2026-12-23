import { Subscription } from '../models/Subscription.js';
import { SUBSCRIPTION_STATUS } from '../constants/subscription.constants.js';
import {
  convertAmount,
  getFxRateSnapshot,
  isSupportedCurrency,
  normalizeCurrencyCode,
  resolveDisplayCurrency,
  roundCurrency,
  toMonthlyAmount,
} from '../services/currencyConverter.js';

/**
 * Analytics Controller
 * Handles multi-currency normalized aggregation statistics for the dashboard and analytics views.
 */

export const getOverview = async (req, res) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const { rates, rateTimestamp, rateSource } = await getFxRateSnapshot();
    const {
      displayCurrency,
      requestedCurrency,
      isFallback: displayCurrencyFallback,
    } = resolveDisplayCurrency(req.query?.displayCurrency, rates);

    // Fetch all non-cancelled subscriptions (ACTIVE and PAUSED) for this user in one query
    const subscriptions = await Subscription.find(
      {
        userId,
        status: { $ne: SUBSCRIPTION_STATUS.CANCELLED },
      },
      {
        name: 1,
        amount: 1,
        currency: 1,
        billingCycle: 1,
        category: 1,
        status: 1,
        isTrial: 1,
        createdAt: 1,
      }
    ).lean();

    let totalMonthlyNormalized = 0;
    let activeCount = 0;
    let trialCount = 0;
    let hasConvertedItems = false;

    const distinctCurrencies = new Set();
    const unsupportedCurrencySet = new Set();
    const unsupportedSubscriptions = [];
    const byCurrencyMap = new Map();
    const categoryMap = new Map();
    const normalizedEntries = [];

    for (const sub of subscriptions) {
      const originalCurrency = normalizeCurrencyCode(sub.currency);
      const rawMonthly = toMonthlyAmount(sub.amount, sub.billingCycle);
      const rawYearly = rawMonthly * 12;
      const supported = isSupportedCurrency(originalCurrency, rates);

      distinctCurrencies.add(originalCurrency);

      if (sub.status === SUBSCRIPTION_STATUS.ACTIVE) {
        activeCount += 1;
      }
      if (sub.isTrial) {
        trialCount += 1;
      }

      // Preserve exact native per-currency totals without conversion loss
      const existingBucket = byCurrencyMap.get(originalCurrency) || {
        currency: originalCurrency,
        monthlyTotal: 0,
        yearlyTotal: 0,
        count: 0,
        isSupported: supported,
      };
      existingBucket.monthlyTotal += rawMonthly;
      existingBucket.yearlyTotal += rawYearly;
      existingBucket.count += 1;
      byCurrencyMap.set(originalCurrency, existingBucket);

      const converted = convertAmount(rawMonthly, originalCurrency, displayCurrency, rates);

      if (converted.isUnsupported) {
        unsupportedCurrencySet.add(originalCurrency);
        unsupportedSubscriptions.push({
          id: sub._id ? String(sub._id) : undefined,
          name: sub.name,
          currency: originalCurrency,
          amount: Number.isFinite(Number(sub.amount)) ? Number(sub.amount) : 0,
          billingCycle: sub.billingCycle,
        });
        continue;
      }

      if (converted.converted) {
        hasConvertedItems = true;
      }

      totalMonthlyNormalized += converted.amount;

      const categoryKey = sub.category || 'other';
      const existingCat = categoryMap.get(categoryKey) || {
        category: categoryKey,
        spend: 0,
        count: 0,
      };
      existingCat.spend += converted.amount;
      existingCat.count += 1;
      categoryMap.set(categoryKey, existingCat);

      normalizedEntries.push({
        createdAt: sub.createdAt,
        monthlyNormalized: converted.amount,
      });
    }

    const unsupportedCurrencies = Array.from(unsupportedCurrencySet).sort();
    const hasMixedCurrencies = distinctCurrencies.size > 1;
    const isEstimated = hasConvertedItems || unsupportedCurrencies.length > 0;

    const monthlySpend = roundCurrency(totalMonthlyNormalized);
    const yearlySpend = roundCurrency(totalMonthlyNormalized * 12);

    const byCurrency = Array.from(byCurrencyMap.values())
      .map((entry) => ({
        currency: entry.currency,
        monthlyTotal: roundCurrency(entry.monthlyTotal),
        yearlyTotal: roundCurrency(entry.yearlyTotal),
        count: entry.count,
        isSupported: entry.isSupported,
      }))
      .sort((a, b) => b.count - a.count || a.currency.localeCompare(b.currency));

    const categories = Array.from(categoryMap.values())
      .sort((a, b) => b.spend - a.spend)
      .slice(0, 5)
      .map((cat) => ({
        category: cat.category,
        spend: roundCurrency(cat.spend),
        count: cat.count,
        percentage:
          totalMonthlyNormalized > 0
            ? Math.round((cat.spend / totalMonthlyNormalized) * 100)
            : 0,
      }));

    // Trend Series (Last 6 Months) using normalized monthly amounts
    const trendSeries = [];
    const today = new Date();

    for (let i = 5; i >= 0; i -= 1) {
      const date = new Date(today.getFullYear(), today.getMonth() - i, 1);
      const monthEnd = new Date(today.getFullYear(), today.getMonth() - i + 1, 0, 23, 59, 59, 999);
      const monthName = date.toLocaleString('default', { month: 'short' });

      const monthSpend = normalizedEntries.reduce((total, entry) => {
        if (entry.createdAt && new Date(entry.createdAt) <= monthEnd) {
          return total + entry.monthlyNormalized;
        }
        return total;
      }, 0);

      trendSeries.push({
        month: monthName,
        amount: roundCurrency(monthSpend),
      });
    }

    const overview = {
      monthlySpend,
      yearlySpend,
      activeCount,
      trialCount,
    };

    return res.status(200).json({
      displayCurrency,
      rateTimestamp,
      rateSource,
      isEstimated,
      hasMixedCurrencies,
      supportedCurrencies: Object.keys(rates),
      unsupportedCount: unsupportedSubscriptions.length,
      unsupportedCurrencies,
      unsupportedSubscriptions,
      displayCurrencyFallback,
      ...(displayCurrencyFallback ? { requestedDisplayCurrency: requestedCurrency } : {}),
      overview,
      byCurrency,
      categories,
      trendSeries,
    });
  } catch (error) {
    console.error('Analytics Error:', error);
    return res.status(500).json({ message: 'Server error computing analytics' });
  }
};
