import UserPreference from '../models/UserPreference.js';
import {
  DEFAULT_DISPLAY_CURRENCY,
  SUPPORTED_CURRENCIES,
  normalizeCurrency,
} from '../constants/currency.constants.js';

const getUserId = (req) => req.user?.id || req.auth?.userId || null;

export const getDisplayCurrency = async (req, res, next) => {
  try {
    const preference = await UserPreference.findOne({ userId: getUserId(req) }).lean();
    return res.json({
      success: true,
      data: {
        displayCurrency: preference?.displayCurrency || DEFAULT_DISPLAY_CURRENCY,
        supportedCurrencies: SUPPORTED_CURRENCIES,
      },
    });
  } catch (error) {
    return next(error);
  }
};

export const updateDisplayCurrency = async (req, res, next) => {
  try {
    const displayCurrency = normalizeCurrency(req.body?.displayCurrency);
    if (!displayCurrency) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_CURRENCY',
          message: `displayCurrency must be one of: ${SUPPORTED_CURRENCIES.join(', ')}`,
        },
      });
    }
    const preference = await UserPreference.findOneAndUpdate(
      { userId: getUserId(req) },
      { $set: { displayCurrency } },
      { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true }
    ).lean();
    return res.json({
      success: true,
      data: {
        displayCurrency: preference.displayCurrency,
        supportedCurrencies: SUPPORTED_CURRENCIES,
      },
    });
  } catch (error) {
    return next(error);
  }
};
