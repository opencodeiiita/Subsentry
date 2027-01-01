import { Subscription } from '../models/Subscription.js';
import { subscriptionsToCsv, subscriptionsToJson } from '../services/subscriptionExport.js';
import { validateSubscriptionInput } from '../validators/subscription.validator.js';
import { calculateMonthlySpend, calculateYearlySpend } from '../services/subscriptionMetrics.js';

export const createSubscription = async (req, res, next) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const { data, errors } = validateSubscriptionInput(req.body);
    if (errors.length > 0) {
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
      if (req.body[field] !== undefined) {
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

export const exportSubscriptions = async (req, res, next) => {
  try {
    const format = String(req.query.format || 'csv').toLowerCase();
    if (!['csv', 'json'].includes(format)) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_FORMAT', message: 'format must be csv or json' },
      });
    }
    const subscriptions = await Subscription.find({ userId: req.user.id })
      .sort({ createdAt: 1 })
      .lean();
    const date = new Date().toISOString().slice(0, 10);
    const filename = `subscriptions-export-${date}.${format}`;
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    if (format === 'json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.send(JSON.stringify(subscriptionsToJson(subscriptions), null, 2));
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    return res.send(subscriptionsToCsv(subscriptions));
  } catch (error) {
    return next(error);
  }
};
