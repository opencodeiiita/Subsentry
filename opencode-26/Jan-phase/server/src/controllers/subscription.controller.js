import { Subscription } from '../models/Subscription.js';
import { validateSubscriptionInput } from '../validators/subscription.validator.js';
import { calculateMonthlySpend, calculateYearlySpend } from '../services/subscriptionMetrics.js';

const EXPORT_COLUMNS = [
  'id',
  'name',
  'amount',
  'currency',
  'billingCycle',
  'category',
  'status',
  'renewalDate',
  'isTrial',
  'trialEndsAt',
  'source',
  'createdAt',
  'updatedAt',
];

const CSV_FORMULA_PREFIX_PATTERN = /^(?:[ \u00A0]*[=+\-@]|[\t\r])/;

const toIsoOrEmpty = (value) => {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : '';
};

const formatExportRecord = (sub) => ({
  id: String(sub._id),
  name: sub.name ?? '',
  amount: sub.amount ?? 0,
  currency: sub.currency ?? 'USD',
  billingCycle: sub.billingCycle ?? '',
  category: sub.category ?? '',
  status: sub.status ?? '',
  renewalDate: toIsoOrEmpty(sub.renewalDate),
  isTrial: Boolean(sub.isTrial),
  trialEndsAt: toIsoOrEmpty(sub.trialEndsAt),
  source: sub.source ?? '',
  createdAt: toIsoOrEmpty(sub.createdAt),
  updatedAt: toIsoOrEmpty(sub.updatedAt),
});

/**
 * Escape a CSV cell according to RFC 4180 and neutralize spreadsheet formula injection.
 */
export const escapeCsvCell = (value) => {
  if (value === null || value === undefined) return '';
  const raw = value instanceof Date ? value.toISOString() : String(value);
  const neutralized = CSV_FORMULA_PREFIX_PATTERN.test(raw) ? `'${raw}` : raw;
  const needsQuotes = /[",\r\n\t]/.test(neutralized);
  const escaped = neutralized.replace(/"/g, '""');
  return needsQuotes ? `"${escaped}"` : escaped;
};

export const serializeSubscriptionsToCsv = (records) => {
  const header = EXPORT_COLUMNS.join(',');
  const rows = records.map((record) =>
    EXPORT_COLUMNS.map((column) => escapeCsvCell(record[column])).join(',')
  );
  return [header, ...rows].join('\r\n');
};

export const exportSubscriptions = async (req, res, next) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const rawFormat = req.query?.format;
    let format;
    if (rawFormat === undefined) {
      format = 'json';
    } else if (typeof rawFormat === 'string') {
      format = rawFormat.trim().toLowerCase();
    } else {
      return res.status(400).json({ message: 'Invalid export format. Use "csv" or "json".' });
    }

    if (format !== 'csv' && format !== 'json') {
      return res.status(400).json({ message: 'Invalid export format. Use "csv" or "json".' });
    }

    const subscriptions = await Subscription.find({ userId })
      .sort({ renewalDate: 1 })
      .select('-__v')
      .lean();

    const records = subscriptions.map(formatExportRecord);
    const dateStamp = new Date().toISOString().slice(0, 10);

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (format === 'csv') {
      const csv = serializeSubscriptionsToCsv(records);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="subsentry-subscriptions-${dateStamp}.csv"`
      );
      return res.status(200).send(csv);
    }

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="subsentry-subscriptions-${dateStamp}.json"`
    );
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
