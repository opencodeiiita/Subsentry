import mongoose from 'mongoose';
import {
  DEFAULT_DISPLAY_CURRENCY,
  SUPPORTED_CURRENCIES,
} from '../constants/currency.constants.js';

const userPreferenceSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, unique: true, index: true, trim: true },
    displayCurrency: {
      type: String,
      enum: SUPPORTED_CURRENCIES,
      default: DEFAULT_DISPLAY_CURRENCY,
      uppercase: true,
      trim: true,
    },
  },
  { timestamps: true }
);

const UserPreference =
  mongoose.models.UserPreference ||
  mongoose.model('UserPreference', userPreferenceSchema);

export default UserPreference;
