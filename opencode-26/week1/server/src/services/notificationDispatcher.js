import { randomUUID } from 'node:crypto';
import { createClerkClient } from '@clerk/backend';
import { NotificationLog } from '../models/NotificationLog.js';

const LEASE_MS = 60_000;
export const DEFAULT_MAX_ATTEMPTS = 3;

class DeliveryError extends Error {}

async function resolveClerkRecipient(userId) {
  if (!process.env.CLERK_SECRET_KEY) {
    const localMock = ['development', 'test'].includes(process.env.NODE_ENV) &&
      (!process.env.RESEND_API_KEY || !process.env.NOTIFICATION_FROM_EMAIL);
    if (localMock) return 'local-preview@example.invalid';
    throw new DeliveryError('Email recipient lookup is not configured.');
  }
  const clerk = createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY });
  const user = await clerk.users.getUser(userId);
  const address = user.emailAddresses.find((item) => item.id === user.primaryEmailAddressId);
  if (!address || address.verification?.status !== 'verified') {
    throw new DeliveryError('No verified primary email address.');
  }
  return address.emailAddress;
}

// The provider receives a stable key for retries of the same delivery.
export function createEmailTransport({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
  if (!env.RESEND_API_KEY || !env.NOTIFICATION_FROM_EMAIL) {
    if (env.NODE_ENV === 'development' || env.NODE_ENV === 'test') {
      return async () => {}; // Local mock; never print recipient details.
    }
    return async () => { throw new DeliveryError('Email transport is not configured.'); };
  }
  return async ({ to, subject, text, idempotencyKey }) => {
    const response = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + env.RESEND_API_KEY,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({ from: env.NOTIFICATION_FROM_EMAIL, to: [to], subject, text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new DeliveryError('Email provider returned HTTP ' + response.status + '.');
  };
}

export async function dispatchNotification({
  userId, subscription, channel, maxAttempts = DEFAULT_MAX_ATTEMPTS,
  resolveRecipient = resolveClerkRecipient, emailTransport,
}) {
  if (!['email', 'in-app'].includes(channel)) throw new Error('Unsupported notification channel.');
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) {
    throw new Error('maxAttempts must be between 1 and 10.');
  }
  const renewalDate = new Date(subscription.renewalDate);
  const key = { userId, subscriptionId: subscription._id, renewalDate, channel };
  const name = String(subscription.name).replace(/[\r\n]/g, ' ').slice(0, 120);
  const title = 'Renewal reminder: ' + name;
  const message = name + ' renews on ' + renewalDate.toISOString().slice(0, 10) + '.';

  let log;
  try {
    log = await NotificationLog.findOneAndUpdate(key, { $setOnInsert: { ...key, title, message } }, {
      upsert: true, new: true, setDefaultsOnInsert: true,
    });
  } catch (error) {
    if (error.code !== 11000) throw error;
    log = await NotificationLog.findOne(key);
    if (!log) throw error;
  }

  // Claim a single delivery atomically. An expired lease can be recovered on the next run.
  const leaseToken = randomUUID();
  const clock = new Date();
  await NotificationLog.updateOne({
    _id: log._id, status: 'PENDING', attempts: { $gte: maxAttempts }, leaseUntil: { $lte: clock },
  }, {
    $set: { status: 'FAILED', lastError: 'Delivery outcome unknown after an expired claim.' },
    $unset: { leaseToken: 1, leaseUntil: 1 },
  });
  const claimed = await NotificationLog.findOneAndUpdate({
    _id: log._id,
    status: { $in: ['PENDING', 'FAILED'] },
    attempts: { $lt: maxAttempts },
    $or: [{ leaseUntil: null }, { leaseUntil: { $lte: clock } }],
  }, {
    $set: { status: 'PENDING', leaseToken, leaseUntil: new Date(clock.getTime() + LEASE_MS), lastError: null },
    $inc: { attempts: 1 },
  }, { new: true });
  if (!claimed) return 'skipped';

  try {
    if (channel === 'email') {
      const to = await resolveRecipient(userId);
      await (emailTransport || createEmailTransport())({
        to, subject: claimed.title, text: claimed.message, idempotencyKey: 'renewal-' + claimed._id,
      });
    }
    const saved = await NotificationLog.updateOne({ _id: claimed._id, leaseToken }, {
      $set: { status: 'SENT', sentAt: new Date(), lastError: null },
      $unset: { leaseToken: 1, leaseUntil: 1 },
    });
    return saved.modifiedCount ? 'sent' : 'skipped';
  } catch (error) {
    await NotificationLog.updateOne({ _id: claimed._id, leaseToken }, {
      $set: { status: 'FAILED', lastError: error instanceof DeliveryError ? error.message : 'Delivery failed.' },
      $unset: { leaseToken: 1, leaseUntil: 1 },
    });
    return 'failed';
  }
}
