import { Schema, model } from 'mongoose';
import {
  DEFAULT_DISPLAY_CURRENCY,
  STATIC_USD_RATES,
} from '../services/currencyConverter.js';

export const SUPPORTED_DISPLAY_CURRENCIES = Object.keys(STATIC_USD_RATES);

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
      default: DEFAULT_DISPLAY_CURRENCY,
      uppercase: true,
      trim: true,
      enum: SUPPORTED_DISPLAY_CURRENCIES,
    },
  },
  { timestamps: true }
);

export const UserPreference = model('UserPreference', userPreferenceSchema);
