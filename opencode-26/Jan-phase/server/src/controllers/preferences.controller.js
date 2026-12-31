import { UserPreference } from '../models/UserPreference.js';
import {
  DEFAULT_DISPLAY_CURRENCY,
  STATIC_USD_RATES,
  isSupportedCurrency,
} from '../services/currencyConverter.js';

/**
 * Get persisted preferences for the authenticated user.
 * GET /api/preferences
 */
export const getPreferences = async (req, res, next) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const preference = await UserPreference.findOne({ userId }).lean();
    if (!preference) {
      return res.status(200).json({
        displayCurrency: DEFAULT_DISPLAY_CURRENCY,
        isDefault: true,
      });
    }

    const currency = isSupportedCurrency(preference.displayCurrency, STATIC_USD_RATES)
      ? preference.displayCurrency
      : DEFAULT_DISPLAY_CURRENCY;

    return res.status(200).json({
      displayCurrency: currency,
      isDefault: false,
      updatedAt: preference.updatedAt,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Persist display currency preference for the authenticated user.
 * PATCH /api/preferences
 */
export const updatePreferences = async (req, res, next) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ message: 'Request body must be a JSON object' });
    }

    const { displayCurrency } = req.body;
    if (typeof displayCurrency !== 'string' || !displayCurrency.trim()) {
      return res.status(400).json({
        message: 'displayCurrency is required and must be a supported ISO currency code',
      });
    }

    const normalized = displayCurrency.trim().toUpperCase();
    if (!isSupportedCurrency(normalized, STATIC_USD_RATES)) {
      return res.status(400).json({
        message: `Unsupported displayCurrency: ${normalized}`,
        supportedCurrencies: Object.keys(STATIC_USD_RATES),
      });
    }

    const preference = await UserPreference.findOneAndUpdate(
      { userId },
      { $set: { displayCurrency: normalized } },
      { upsert: true, new: true, runValidators: true }
    ).lean();

    return res.status(200).json({
      displayCurrency: preference.displayCurrency,
      isDefault: false,
      updatedAt: preference.updatedAt,
    });
  } catch (error) {
    return next(error);
  }
};
