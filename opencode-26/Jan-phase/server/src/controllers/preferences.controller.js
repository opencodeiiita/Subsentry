import { UserPreference } from '../models/UserPreference.js';
import { DEFAULT_DISPLAY_CURRENCY, STATIC_USD_RATES } from '../services/currencyConverter.js';

function isValidCurrency(currency) {
  return typeof currency === 'string' && /^[A-Z]{3}$/.test(currency)
    && Object.hasOwn(STATIC_USD_RATES, currency);
}

export async function getPreferences(req, res) {
  const userId = req.user?.id;
  if (!userId) return res.status(401).json({ message: 'Unauthorized' });

  const preference = await UserPreference.findOne({ userId }).select('displayCurrency -_id').lean();
  const currency = preference?.displayCurrency;
  return res.set('Cache-Control', 'no-store').json({
    displayCurrency: isValidCurrency(currency) ? currency : DEFAULT_DISPLAY_CURRENCY,
  });
}

export async function updatePreferences(req, res) {
  const userId = req.user?.id;
  if (!userId) return res.status(401).json({ message: 'Unauthorized' });

  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'displayCurrency')
      || !isValidCurrency(body.displayCurrency)) {
    return res.status(400).json({
      error: { code: 'INVALID_DISPLAY_CURRENCY', message: 'Provide a supported uppercase displayCurrency.' },
    });
  }

  // Identity comes only from the verified session, never a body or query parameter.
  const preference = await UserPreference.findOneAndUpdate(
    { userId },
    { $set: { displayCurrency: body.displayCurrency } },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
  );

  return res.set('Cache-Control', 'no-store').json({ displayCurrency: preference.displayCurrency });
}
