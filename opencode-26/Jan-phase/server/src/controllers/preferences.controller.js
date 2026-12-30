import { UserPreference } from '../models/UserPreference.js';
import {
  DEFAULT_DISPLAY_CURRENCY,
  STATIC_USD_RATES,
  isSupportedCurrency,
  normalizeCurrencyCode,
} from '../services/currencyConverter.js';

export const getPreferences = async (req, res, next) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const pref = await UserPreference.findOne({ userId }).lean();
    return res.status(200).json({
      displayCurrency: pref?.displayCurrency || DEFAULT_DISPLAY_CURRENCY,
    });
  } catch (error) {
    return next(error);
  }
};

export const updatePreferences = async (req, res, next) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const rawCurrency = req.body?.displayCurrency;
    const code = normalizeCurrencyCode(rawCurrency, '');
    if (!code || !isSupportedCurrency(code, STATIC_USD_RATES)) {
      return res.status(400).json({
        message: 'Unsupported displayCurrency',
        supportedCurrencies: Object.keys(STATIC_USD_RATES),
      });
    }

    const pref = await UserPreference.findOneAndUpdate(
      { userId },
      { $set: { displayCurrency: code } },
      { new: true, upsert: true, runValidators: true }
    ).lean();

    return res.status(200).json({
      displayCurrency: pref.displayCurrency,
    });
  } catch (error) {
    return next(error);
  }
};
