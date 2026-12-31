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

const EXPORT_COLUMNS = [
  'id',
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
  'createdAt',
  'updatedAt',
];

const CSV_FORMULA_PREFIX_RE = /^[\t\r\n ]*[=+\-@\t\r]/;

export function escapeCsvCell(value) {
  if (value === null || value === undefined) return '';
  let str = value instanceof Date ? value.toISOString() : String(value);
  if (CSV_FORMULA_PREFIX_RE.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function serializeSubscriptionForExport(sub) {
  return {
    id: String(sub._id),
    name: sub.name ?? '',
    amount: sub.amount ?? 0,
    currency: sub.currency ?? 'USD',
    billingCycle: sub.billingCycle ?? '',
    category: sub.category ?? '',
    renewalDate: sub.renewalDate ? new Date(sub.renewalDate).toISOString() : '',
    isTrial: Boolean(sub.isTrial),
    trialEndsAt: sub.trialEndsAt ? new Date(sub.trialEndsAt).toISOString() : '',
    source: sub.source ?? '',
    status: sub.status ?? '',
    createdAt: sub.createdAt ? new Date(sub.createdAt).toISOString() : '',
    updatedAt: sub.updatedAt ? new Date(sub.updatedAt).toISOString() : '',
  };
}

export function buildSubscriptionsCsv(records) {
  const header = EXPORT_COLUMNS.join(',');
  const lines = records.map((row) =>
    EXPORT_COLUMNS.map((col) => escapeCsvCell(row[col])).join(',')
  );
  return [header, ...lines].join('\r\n');
}

export const exportSubscriptions = async (req, res, next) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const rawFormat = req.query?.format;
    let format = 'json';
    if (rawFormat !== undefined) {
      if (typeof rawFormat !== 'string') {
        return res.status(400).json({
          message: 'Unsupported export format. Allowed formats: csv, json',
          error: {
            code: 'INVALID_EXPORT_FORMAT',
            message: 'Unsupported export format. Allowed formats: csv, json',
          },
        });
      }
      format = rawFormat.trim().toLowerCase();
      if (format !== 'csv' && format !== 'json') {
        return res.status(400).json({
          message: 'Unsupported export format. Allowed formats: csv, json',
          error: {
            code: 'INVALID_EXPORT_FORMAT',
            message: 'Unsupported export format. Allowed formats: csv, json',
          },
        });
      }
    }

    const docs = await Subscription.find({ userId })
      .sort({ renewalDate: 1, _id: 1 })
      .select('-__v -userId')
      .lean();

    const records = docs.map(serializeSubscriptionForExport);
    res.setHeader('Cache-Control', 'no-store');

    if (format === 'csv') {
      const csv = buildSubscriptionsCsv(records);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="subsentry-subscriptions.csv"');
      return res.status(200).send(csv);
    }

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="subsentry-subscriptions.json"');
    return res.status(200).send(
      JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          count: records.length,
          subscriptions: records,
        },
        null,
        2
      )
    );
  } catch (error) {
    return next(error);
  }
};
