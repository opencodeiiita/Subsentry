import mongoose from 'mongoose';
import { Subscription } from '../models/Subscription.js';
import { validateSubscriptionInput } from '../validators/subscription.validator.js';
import { calculateMonthlySpend, calculateYearlySpend } from '../services/subscriptionMetrics.js';

export const createSubscription = async (req, res, next) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const { valid, data, errors } = validateSubscriptionInput(req.body);
    if (!valid) {
      return res.status(400).json({ message: errors[0].message, errors });
    }

    const subscription = new Subscription({
      ...data,
      userId,
    });

    const savedSubscription = await subscription.save();

    return res.status(201).json({
      message: 'Subscription created successfully',
      subscription: savedSubscription,
    });
  } catch (error) {
    return next(error);
  }
};

export const getUserSubscriptions = async (req, res, next) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const subscriptions = await Subscription.find({ userId })
      .sort({ renewalDate: 1 })
      .select('-__v');

    const monthlySpend = calculateMonthlySpend(subscriptions);
    const yearlySpend = calculateYearlySpend(subscriptions);

    return res.status(200).json({
      data: subscriptions,
      meta: {
        monthlySpend,
        yearlySpend,
      },
    });
  } catch (error) {
    return next(error);
  }
};

export const updateSubscription = async (req, res, next) => {
  try {
    const userId = req.user?.id;
    const { id } = req.params;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_ID', message: 'Invalid subscription ID.' },
      });
    }

    const subscription = await Subscription.findOne({ _id: id, userId });
    if (!subscription) {
      return res.status(404).json({ message: 'Subscription not found' });
    }

    const allowedUpdates = [
      'name',
      'amount',
      'currency',
      'billingCycle',
      'category',
      'renewalDate',
      'isTrial',
      'trialEndsAt',
      'source',
      'status',
      'notes',
    ];

    allowedUpdates.forEach((field) => {
      if (req.body?.[field] !== undefined) {
        subscription[field] = req.body[field];
      }
    });

    const updatedSubscription = await subscription.save();

    return res.status(200).json({
      message: 'Subscription updated successfully',
      subscription: updatedSubscription,
    });
  } catch (error) {
    return next(error);
  }
};

export const deleteSubscription = async (req, res, next) => {
  try {
    const userId = req.user?.id;
    const { id } = req.params;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_ID', message: 'Invalid subscription ID.' },
      });
    }

    const subscription = await Subscription.findOneAndDelete({ _id: id, userId });
    if (!subscription) {
      return res.status(404).json({ message: 'Subscription not found' });
    }

    return res.status(200).json({
      message: 'Subscription deleted successfully',
    });
  } catch (error) {
    return next(error);
  }
};
