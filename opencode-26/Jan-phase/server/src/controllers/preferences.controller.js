import { UserPreference } from '../models/UserPreference.js';
import {
  DEFAULT_DISPLAY_CURRENCY,
  normaliseCurrency,
} from '../constants/currency.constants.js';

/** GET /api/preferences - the signed-in user's display preferences, with a safe default. */
export const getPreferences = async (req, res, next) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const stored = await UserPreference.findOne({ userId }).lean();
    return res.status(200).json({
      preferences: {
        displayCurrency: stored?.displayCurrency ?? DEFAULT_DISPLAY_CURRENCY,
      },
    });
  } catch (error) {
    return next(error);
  }
};

/** PATCH /api/preferences - persist the display currency for the signed-in user only. */
export const updatePreferences = async (req, res, next) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const currency = normaliseCurrency(req.body?.displayCurrency);
    if (!currency) {
      return res.status(400).json({
        message: 'Unsupported displayCurrency.',
        supported: true,
      });
    }

    const saved = await UserPreference.findOneAndUpdate(
      { userId },
      { $set: { displayCurrency: currency } },
      { new: true, upsert: true, setDefaultsOnInsert: true, runValidators: true },
    ).lean();

    return res.status(200).json({
      preferences: { displayCurrency: saved.displayCurrency },
    });
  } catch (error) {
    return next(error);
  }
};

export default { getPreferences, updatePreferences };
