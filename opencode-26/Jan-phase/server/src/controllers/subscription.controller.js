import { Subscription } from '../models/Subscription.js';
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

// This list intentionally excludes internal owner IDs and Gmail candidate references.
const EXPORT_FIELDS = Object.freeze([
  'name', 'amount', 'currency', 'billingCycle', 'category', 'renewalDate',
  'isTrial', 'trialEndsAt', 'source', 'status', 'createdAt', 'updatedAt',
]);

function csvCell(value) {
  if (value === null || value === undefined) return '""';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  let text = value instanceof Date ? value.toISOString() : String(value);
  // Quoting alone cannot stop formulas. Protect initial tabs/newlines as well as
  // formula markers after whitespace (including full-width spreadsheet operators).
  if (/^[\t\r\n]|^\s*[=+\-@＝＋－＠]/u.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}

export const exportSubscriptions = async (req, res, next) => {
  try {
    const format = req.query.format;
    if (format !== 'csv' && format !== 'json') {
      return res.status(400).json({ message: 'Export format must be csv or json.' });
    }

    const subscriptions = await Subscription.find({ userId: req.user.id })
      .sort({ renewalDate: 1, _id: 1 })
      .select(EXPORT_FIELDS.join(' ') + ' -_id')
      .lean();

    // Explicit projection again at the output boundary, preserving native amounts.
    const rows = subscriptions.map((subscription) =>
      Object.fromEntries(EXPORT_FIELDS.map((field) => [field, subscription[field] ?? null]))
    );

    res.set('Cache-Control', 'no-store');
    res.attachment('subscriptions.' + format);
    if (format === 'json') return res.json(rows);

    const csv = [EXPORT_FIELDS.join(','), ...rows.map((row) =>
      EXPORT_FIELDS.map((field) => csvCell(row[field])).join(',')
    )].join('\r\n') + '\r\n';
    return res.type('text/csv').send(csv);
  } catch (error) {
    return next(error);
  }
};
