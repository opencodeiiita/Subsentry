import { UserPreference } from '../models/UserPreference.js';
import {
  DEFAULT_DISPLAY_CURRENCY,
  getFxRateSnapshot,
  isSupportedCurrency,
  normalizeCurrencyCode,
} from '../services/currencyConverter.js';

const CURRENCY_CODE_RE = /^[A-Z]{3}$/;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || value instanceof Date) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

/**
 * Get the signed-in user's display preferences (falls back to USD when unset).
 * GET /api/preferences
 */
export async function getPreferences(req, res) {
  const userId = req.user?.id;
  if (!userId) {
    return res.status(401).json({
      error: { code: 'UNAUTHORIZED', message: 'Authentication required.' },
    });
  }

  const [pref, fxSnapshot] = await Promise.all([
    UserPreference.findOne({ userId }).lean(),
    getFxRateSnapshot(),
  ]);

  const storedCurrency = pref?.displayCurrency
    ? normalizeCurrencyCode(pref.displayCurrency, DEFAULT_DISPLAY_CURRENCY)
    : DEFAULT_DISPLAY_CURRENCY;

  const displayCurrency = isSupportedCurrency(storedCurrency, fxSnapshot.rates)
    ? storedCurrency
    : DEFAULT_DISPLAY_CURRENCY;

  return res.status(200).json({
    displayCurrency,
    isDefault: !pref,
  });
}

/**
 * Persist the signed-in user's preferred display currency.
 * PATCH /api/preferences
 */
export async function updatePreferences(req, res) {
  const userId = req.user?.id;
  if (!userId) {
    return res.status(401).json({
      error: { code: 'UNAUTHORIZED', message: 'Authentication required.' },
    });
  }

  if (!isPlainObject(req.body)) {
    return res.status(400).json({
      message: 'Request body must be a JSON object',
      error: { code: 'INVALID_PAYLOAD', message: 'Request body must be a JSON object' },
    });
  }

  const rawCurrency = req.body.displayCurrency;
  if (typeof rawCurrency !== 'string' || !rawCurrency.trim()) {
    return res.status(400).json({
      message: 'displayCurrency must be a valid 3-letter supported currency code',
      error: {
        code: 'INVALID_CURRENCY',
        message: 'displayCurrency must be a valid 3-letter supported currency code',
      },
    });
  }

  const displayCurrency = normalizeCurrencyCode(rawCurrency, '');
  const { rates } = await getFxRateSnapshot();

  if (!CURRENCY_CODE_RE.test(displayCurrency) || !isSupportedCurrency(displayCurrency, rates)) {
    return res.status(400).json({
      message: `Unsupported displayCurrency: ${rawCurrency}`,
      error: {
        code: 'UNSUPPORTED_CURRENCY',
        message: `Unsupported displayCurrency: ${rawCurrency}`,
      },
    });
  }

  const updated = await UserPreference.findOneAndUpdate(
    { userId },
    { $set: { displayCurrency } },
    { upsert: true, new: true, runValidators: true }
  ).lean();

  return res.status(200).json({
    displayCurrency: updated.displayCurrency,
    isDefault: false,
  });
}
