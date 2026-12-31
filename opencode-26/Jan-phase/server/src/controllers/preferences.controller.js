import { UserPreference } from '../models/UserPreference.js';
import { DEFAULT_DISPLAY_CURRENCY, STATIC_USD_RATES } from '../services/currencyConverter.js';

export async function getPreferences(req, res, next) {
  try {
    const preference = await UserPreference.findOne({ userId: req.user.id });
    res.set('Cache-Control', 'no-store').json({
      displayCurrency: preference?.displayCurrency ?? DEFAULT_DISPLAY_CURRENCY,
    });
  } catch (error) { next(error); }
}

export async function updatePreferences(req, res, next) {
  try {
    const displayCurrency = req.body?.displayCurrency;
    if (typeof displayCurrency !== 'string' || !Object.hasOwn(STATIC_USD_RATES, displayCurrency)) {
      return res.status(400).json({ message: 'Unsupported display currency.' });
    }
    const preference = await UserPreference.findOneAndUpdate(
      { userId: req.user.id }, { $set: { displayCurrency } },
      { upsert: true, new: true, runValidators: true }
    );
    return res.set('Cache-Control', 'no-store').json({ displayCurrency: preference.displayCurrency });
  } catch (error) { return next(error); }
}
