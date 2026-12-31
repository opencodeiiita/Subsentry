import { Schema, model } from 'mongoose';
import {
  DEFAULT_DISPLAY_CURRENCY,
  STATIC_USD_RATES,
} from '../services/currencyConverter.js';

const SUPPORTED_CURRENCY_CODES = Object.keys(STATIC_USD_RATES);

const userPreferenceSchema = new Schema(
  {
    userId: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    displayCurrency: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      enum: SUPPORTED_CURRENCY_CODES,
      default: DEFAULT_DISPLAY_CURRENCY,
    },
  },
  { timestamps: true }
);

export const UserPreference = model('UserPreference', userPreferenceSchema);
