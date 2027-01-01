import { Schema, model } from 'mongoose';
import { DEFAULT_DISPLAY_CURRENCY } from '../constants/currency.constants.js';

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
      default: DEFAULT_DISPLAY_CURRENCY,
    },
  },
  { timestamps: true },
);

export const UserPreference = model('UserPreference', userPreferenceSchema);
