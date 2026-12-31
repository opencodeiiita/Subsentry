import { Schema, model } from 'mongoose';
import { STATIC_USD_RATES, DEFAULT_DISPLAY_CURRENCY } from '../services/currencyConverter.js';

export const UserPreference = model('UserPreference', new Schema({
  userId: { type: String, required: true, unique: true },
  displayCurrency: {
    type: String, enum: Object.keys(STATIC_USD_RATES), default: DEFAULT_DISPLAY_CURRENCY,
  },
}, { timestamps: true }));
