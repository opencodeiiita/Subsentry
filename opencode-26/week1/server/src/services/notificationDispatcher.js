import { NotificationLog } from '../models/NotificationLog.js';

const MAX_ATTEMPTS = 3;
const CLAIM_MS = 60_000;
class DeliveryError extends Error {}

export async function sendRenewalEmail({ userId, message, idempotencyKey }) {
  const { NODE_ENV, CLERK_SECRET_KEY, RESEND_API_KEY, NOTIFICATION_FROM_EMAIL } = process.env;
  if (!RESEND_API_KEY && ['development', 'test'].includes(NODE_ENV)) {
    console.info('[renewals] Mock email accepted');
    return;
  }
  if (!CLERK_SECRET_KEY || !RESEND_API_KEY || !NOTIFICATION_FROM_EMAIL) {
    throw new DeliveryError('Email delivery is not configured');
  }

  // Resolve the account owner, even when a subscription was entered without Gmail.
  const account = await fetch('https://api.clerk.com/v1/users/' + encodeURIComponent(userId), {
    headers: { Authorization: 'Bearer ' + CLERK_SECRET_KEY },
    signal: AbortSignal.timeout(10_000),
  });
  if (!account.ok) throw new DeliveryError('Account lookup failed: HTTP ' + account.status);
  const user = await account.json();
  const recipient = user.email_addresses.find(address =>
    address.id === user.primary_email_address_id && address.verification?.status === 'verified');
  if (!recipient?.email_address) throw new DeliveryError('No verified primary email');

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + RESEND_API_KEY,
      'Content-Type': 'application/json',
      'Idempotency-Key': idempotencyKey,
    },
    body: JSON.stringify({
      from: NOTIFICATION_FROM_EMAIL,
      to: [recipient.email_address],
      subject: 'Upcoming subscription renewal',
      text: message,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new DeliveryError('Email delivery failed: HTTP ' + response.status);
}

export async function dispatchNotification(subscription, channel, emailTransport = sendRenewalEmail) {
  const { _id: subscriptionId, userId, renewalDate, name, amount, currency } = subscription;
  const key = { userId, subscriptionId, renewalDate, channel };
  const now = new Date();
  const expired = new Date(now.getTime() - CLAIM_MS);
  const message = `${name} renews on ${renewalDate.toISOString().slice(0, 10)} for ${currency} ${amount}.`;

  // In-app delivery is the insert itself. For email, claim one attempt before doing I/O.
  const inApp = channel === 'in-app';
  let log;
  try {
    log = await NotificationLog.findOneAndUpdate({
      ...key,
      attempts: { $lt: MAX_ATTEMPTS },
      $or: [
        { status: 'FAILED' },
        { status: 'PENDING', claimedAt: null },
        { status: 'PENDING', claimedAt: { $lte: expired } },
      ],
    }, {
      $setOnInsert: { message },
      $set: inApp
        ? { status: 'SENT', sentAt: now, lastError: null }
        : { status: 'PENDING', claimedAt: now },
      $inc: { attempts: 1 },
    }, { upsert: true, new: true });
  } catch (error) {
    // The unique cycle index rejects an upsert for a sent, busy or exhausted row.
    if (error.code !== 11000) throw error;
    return 'skipped';
  }
  if (inApp) return 'sent';

  // A worker returning after its lease expires cannot overwrite a newer attempt.
  const claim = { _id: log._id, status: 'PENDING', attempts: log.attempts };
  let lastError = null;
  try {
    await emailTransport({ userId, message: log.message, idempotencyKey: String(log._id) });
  } catch (error) {
    // Provider response bodies and arbitrary transport errors can contain secrets.
    lastError = error instanceof DeliveryError ? error.message : 'Email transport failed';
  }
  const result = await NotificationLog.updateOne(claim, {
    $set: {
      status: lastError ? 'FAILED' : 'SENT',
      lastError,
      sentAt: lastError ? null : new Date(),
    },
    $unset: { claimedAt: 1 },
  });
  if (!result.modifiedCount) return 'skipped';
  return lastError ? 'failed' : 'sent';
}

export async function closeExpiredAttempts() {
  await NotificationLog.updateMany({
    status: 'PENDING',
    attempts: { $gte: MAX_ATTEMPTS },
    claimedAt: { $lte: new Date(Date.now() - CLAIM_MS) },
  }, {
    $set: { status: 'FAILED', lastError: 'Final delivery attempt expired' },
    $unset: { claimedAt: 1 },
  });
}
