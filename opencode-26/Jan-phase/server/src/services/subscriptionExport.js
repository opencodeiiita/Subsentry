// Keep exports limited to user-facing subscription data rather than arbitrary model fields.
export const EXPORT_FIELDS = [
  'name', 'amount', 'currency', 'billingCycle', 'category', 'renewalDate',
  'isTrial', 'trialEndsAt', 'source', 'status', 'createdAt', 'updatedAt',
];

// Quoting CSV fields alone does not prevent spreadsheet formula evaluation.
// Handle formula prefixes, including leading whitespace and control characters.
export function encodeCsvCell(value) {
  let text = value instanceof Date ? value.toISOString() : String(value ?? '');
  if (/^\s*[=+\-@＝＋－＠\t\r\n]/u.test(text)) {
    text = "'" + text;
  }
  return '"' + text.replace(/"/g, '""') + '"';
}

export function toCsv(subscriptions) {
  const rows = subscriptions.map((subscription) =>
    EXPORT_FIELDS.map((field) => encodeCsvCell(subscription[field])).join(',')
  );
  return [EXPORT_FIELDS.join(','), ...rows].join('\r\n') + '\r\n';
}
