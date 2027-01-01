import {
  SUPPORTED_DISPLAY_CURRENCIES,
  UserPreference,
} from '../models/UserPreference.js';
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
      return res.status(401).json({
        error: { code: 'UNAUTHORIZED', message: 'Authentication required.' },
      });
    }

    const pref = await UserPreference.findOne({ userId }).lean();
    if (!pref) {
      return res.status(200).json({
        displayCurrency: DEFAULT_DISPLAY_CURRENCY,
        isDefault: true,
      });
    }

    const displayCurrency = isSupportedCurrency(pref.displayCurrency, STATIC_USD_RATES)
      ? normalizeCurrencyCode(pref.displayCurrency, DEFAULT_DISPLAY_CURRENCY)
      : DEFAULT_DISPLAY_CURRENCY;

    return res.status(200).json({
      displayCurrency,
      isDefault: false,
      updatedAt: pref.updatedAt,
    });
  } catch (error) {
    return next(error);
  }
};

export const updatePreferences = async (req, res, next) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({
        error: { code: 'UNAUTHORIZED', message: 'Authentication required.' },
      });
    }

    const rawCurrency = req.body?.displayCurrency;
    if (typeof rawCurrency !== 'string' || !rawCurrency.trim()) {
      return res.status(400).json({
        error: {
          code: 'INVALID_CURRENCY',
          message: 'displayCurrency must be a valid supported ISO currency code.',
        },
        supportedCurrencies: SUPPORTED_DISPLAY_CURRENCIES,
      });
    }

    const normalized = normalizeCurrencyCode(rawCurrency, '');
    if (!isSupportedCurrency(normalized, STATIC_USD_RATES)) {
      return res.status(400).json({
        error: {
          code: 'INVALID_CURRENCY',
          message: `Unsupported displayCurrency '${normalized}'.`,
        },
        supportedCurrencies: SUPPORTED_DISPLAY_CURRENCIES,
      });
    }

    const pref = await UserPreference.findOneAndUpdate(
      { userId },
      { $set: { displayCurrency: normalized } },
      { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true }
    ).lean();

    return res.status(200).json({
      displayCurrency: pref.displayCurrency,
      isDefault: false,
      updatedAt: pref.updatedAt,
    });
  } catch (error) {
    return next(error);
  }
};
