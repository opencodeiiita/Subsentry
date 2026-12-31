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

const EXPORT_FIELDS = [
  'name', 'amount', 'currency', 'billingCycle', 'category', 'renewalDate',
  'isTrial', 'trialEndsAt', 'source', 'status', 'createdAt', 'updatedAt',
];

function csvCell(value) {
  if (value === null || value === undefined) return '""';
  let text = value instanceof Date ? value.toISOString() : String(value);
  // Excel may ignore leading spaces or other whitespace before formula markers.
  if (typeof value === 'string' && (/^[\t\r\n]/.test(text) || /^\s*[=+\-@]/.test(text))) {
    text = "'" + text;
  }
  return '"' + text.replaceAll('"', '""') + '"';
}

export async function exportSubscriptions(req, res, next) {
  try {
    const format = req.query.format;
    if (format !== 'csv' && format !== 'json') {
      return res.status(400).json({ message: 'Export format must be csv or json.' });
    }
    const subscriptions = await Subscription.find({ userId: req.user.id })
      .select(EXPORT_FIELDS.join(' ') + ' -_id').sort({ renewalDate: 1, _id: 1 }).lean();
    res.set({
      'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="subscriptions.${format}"`,
      'X-Content-Type-Options': 'nosniff',
    });
    if (format === 'json') return res.json(subscriptions);
    const rows = subscriptions.map(row => EXPORT_FIELDS.map(field => csvCell(row[field])).join(','));
    return res.type('text/csv').send([EXPORT_FIELDS.join(','), ...rows].join('\r\n') + '\r\n');
  } catch (error) { return next(error); }
}
