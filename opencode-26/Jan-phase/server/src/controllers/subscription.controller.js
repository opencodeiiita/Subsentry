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

const CSV_INJECTION_START = /^[=+\-@\t\r]/;
const EXPORT_COLUMNS = [
  'name',
  'amount',
  'currency',
  'billingCycle',
  'category',
  'renewalDate',
  'status',
];

/** Quote a CSV cell and neutralise spreadsheet formula injection. */
function toCsvCell(value) {
  let text = value === null || value === undefined ? '' : String(value);
  if (CSV_INJECTION_START.test(text)) {
    text = `'${text}`;
  }
  if (/[",\n\r]/.test(text)) {
    text = `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/**
 * GET /api/subscriptions/export?format=csv|json
 * Exports only the signed-in user's subscriptions. CSV cells that could be read
 * as a spreadsheet formula are prefixed with a single quote so a downloaded
 * file cannot execute anything when it is opened.
 */
export const exportSubscriptions = async (req, res, next) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const format = String(req.query?.format ?? '').toLowerCase();
    if (!['csv', 'json'].includes(format)) {
      return res.status(400).json({
        message: 'Unsupported export format. Use format=csv or format=json.',
      });
    }

    const rows = await Subscription.find({ userId }).sort({ renewalDate: 1, _id: 1 }).lean();
    const stamp = new Date().toISOString().slice(0, 10);

    if (format === 'json') {
      const payload = rows.map((row) => ({
        name: row.name,
        amount: row.amount,
        currency: row.currency,
        billingCycle: row.billingCycle,
        category: row.category,
        renewalDate: row.renewalDate,
        status: row.status,
      }));
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="subscriptions-${stamp}.json"`);
      return res.status(200).send(JSON.stringify(payload, null, 2));
    }

    const header = EXPORT_COLUMNS.join(',');
    const body = rows
      .map((row) => EXPORT_COLUMNS.map((column) => toCsvCell(row[column])).join(','))
      .join('\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="subscriptions-${stamp}.csv"`);
    return res.status(200).send(`${header}\n${body}${body ? '\n' : ''}`);
  } catch (error) {
    return next(error);
  }
};
