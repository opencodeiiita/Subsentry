export const EXPORT_COLUMNS = [
  'id', 'name', 'vendor', 'amount', 'currency', 'billingCycle', 'category',
  'status', 'isTrial', 'trialEndsAt', 'renewalDate', 'source', 'notes',
  'createdAt', 'updatedAt',
];

const dateOnly = (value) => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
};

export const toExportRecord = (subscription) => {
  const item = subscription?.toObject ? subscription.toObject() : subscription || {};
  return {
    id: item._id ? String(item._id) : item.id ? String(item.id) : null,
    name: item.name ?? null,
    vendor: item.vendor ?? null,
    amount: typeof item.amount === 'number' ? item.amount : null,
    currency: item.currency ?? null,
    billingCycle: item.billingCycle ?? null,
    category: item.category ?? null,
    status: item.status ?? null,
    isTrial: Boolean(item.isTrial),
    trialEndsAt: dateOnly(item.trialEndsAt),
    renewalDate: dateOnly(item.renewalDate),
    source: item.source ?? null,
    notes: item.notes ?? null,
    createdAt: dateOnly(item.createdAt),
    updatedAt: dateOnly(item.updatedAt),
  };
};

export const escapeCsvValue = (value) => {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

export const subscriptionsToCsv = (subscriptions = []) => {
  const rows = subscriptions.map((item) => {
    const record = toExportRecord(item);
    return EXPORT_COLUMNS.map((column) => escapeCsvValue(record[column])).join(',');
  });
  return [EXPORT_COLUMNS.join(','), ...rows].join('\n') + '\n';
};

export const subscriptionsToJson = (subscriptions = []) =>
  subscriptions.map(toExportRecord);
