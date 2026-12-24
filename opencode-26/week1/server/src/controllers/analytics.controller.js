import { Subscription } from '../models/Subscription.js';
import { SUBSCRIPTION_STATUS } from '../constants/subscription.constants.js';
import {
  DEFAULT_DISPLAY_CURRENCY,
  buildCurrencyAnalytics,
  getFxSnapshot,
} from '../services/currencyConverter.js';

/**
 * Analytics Controller
 * Handles currency-normalized aggregation statistics for the dashboard & analytics views.
 */
export const getOverview = async (req, res) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const displayCurrency =
      typeof req.query?.displayCurrency === 'string' && req.query.displayCurrency.trim()
        ? req.query.displayCurrency.trim().toUpperCase()
        : DEFAULT_DISPLAY_CURRENCY;

    const [subscriptions, fxSnapshot] = await Promise.all([
      Subscription.find(
        {
          userId,
          status: { $ne: SUBSCRIPTION_STATUS.CANCELLED },
        },
        {
          amount: 1,
          currency: 1,
          billingCycle: 1,
          category: 1,
          status: 1,
          isTrial: 1,
          createdAt: 1,
        }
      ).lean(),
      getFxSnapshot(),
    ]);

    const payload = buildCurrencyAnalytics(subscriptions, {
      displayCurrency,
      fxSnapshot,
    });

    return res.status(200).json(payload);
  } catch (error) {
    console.error('Analytics Error:', error);
    return res.status(500).json({ message: 'Server error computing analytics' });
  }
};
