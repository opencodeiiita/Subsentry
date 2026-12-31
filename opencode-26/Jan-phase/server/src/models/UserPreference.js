import { Schema, model } from 'mongoose';
import { DEFAULT_DISPLAY_CURRENCY, STATIC_USD_RATES } from '../services/currencyConverter.js';

const userPreferenceSchema = new Schema(
  {
    userId: { type: String, required: true, unique: true, immutable: true },
    displayCurrency: {
      type: String,
      enum: Object.keys(STATIC_USD_RATES),
      default: DEFAULT_DISPLAY_CURRENCY,
      required: true,
    },
  },
  { timestamps: true }
);

export const UserPreference = model('UserPreference', userPreferenceSchema);
