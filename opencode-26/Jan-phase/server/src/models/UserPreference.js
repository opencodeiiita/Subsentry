import { Schema, model } from 'mongoose';
import { DEFAULT_CURRENCY } from '../constants/subscription.constants.js';

// Keep the supported display currencies in sync with the dashboard selectors.
export const DISPLAY_CURRENCIES = Object.freeze([
  'USD', 'INR', 'EUR', 'GBP', 'CAD', 'AUD', 'JPY', 'SGD',
]);

const userPreferenceSchema = new Schema({
  userId: { type: String, required: true, unique: true },
  displayCurrency: {
    type: String,
    enum: DISPLAY_CURRENCIES,
    default: DEFAULT_CURRENCY,
    required: true,
  },
}, { timestamps: true });

export const UserPreference = model('UserPreference', userPreferenceSchema);
