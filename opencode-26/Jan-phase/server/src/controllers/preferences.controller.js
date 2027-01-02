import { UserPreference, DISPLAY_CURRENCIES } from '../models/UserPreference.js';
import { DEFAULT_CURRENCY } from '../constants/subscription.constants.js';

function preferenceResponse(res, preference) {
  res.set('Cache-Control', 'no-store');
  return res.json({
    displayCurrency: preference?.displayCurrency ?? DEFAULT_CURRENCY,
  });
}

export async function getPreferences(req, res, next) {
  try {
    const preference = await UserPreference.findOne({ userId: req.user.id }).lean();
    return preferenceResponse(res, preference);
  } catch (error) {
    return next(error);
  }
}

export async function updatePreferences(req, res, next) {
  const { body } = req;
  if (!body || Array.isArray(body) || Object.keys(body).length !== 1 ||
      !DISPLAY_CURRENCIES.includes(body.displayCurrency)) {
    return res.status(400).json({ message: 'Provide one supported displayCurrency code.' });
  }
  try {
    const update = { $set: { displayCurrency: body.displayCurrency } };
    const owner = { userId: req.user.id };
    let preference;
    try {
      preference = await UserPreference.findOneAndUpdate(owner, update, {
        upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true,
      }).lean();
    } catch (error) {
      // Two first-time saves can race on the unique owner index. Retry as an update.
      if (error?.code !== 11000) throw error;
      preference = await UserPreference.findOneAndUpdate(owner, update, {
        new: true, runValidators: true,
      }).lean();
      if (!preference) throw error;
    }
    return preferenceResponse(res, preference);
  } catch (error) {
    return next(error);
  }
}
