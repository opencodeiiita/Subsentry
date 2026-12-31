import mongoose from 'mongoose';
import { DEFAULT_DISPLAY_CURRENCY } from '../services/currencyConverter.js';

const { Schema, model } = mongoose;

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
      match: /^[A-Z]{3}$/,
    },
  },
  { timestamps: true }
);

export const UserPreference =
  mongoose.models.UserPreference || model('UserPreference', userPreferenceSchema);
