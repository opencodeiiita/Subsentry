import { NotificationLog } from '../models/NotificationLog.js';

/**
 * Normalizes a date to start-of-day UTC so repeated runs on the same
 * renewal cycle map to the exact same unique compound index key.
 */
export function normalizeRenewalDate(date) {
  const d = new Date(date);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/**
 * Safe default console/mock email transport for local development and tests.
 */
export function createConsoleEmailTransport() {
  return {
    name: 'console',
    async send({ to, subject, text, metadata }) {
      console.log(`[Notification:Email:Mock] to=${to || 'unknown'} subject="${subject}"`, {
        subscriptionId: metadata?.subscriptionId,
        renewalDate: metadata?.renewalDate,
      });
      return { delivered: true, transport: 'console', preview: text };
    },
  };
}

let activeEmailTransport = createConsoleEmailTransport();

/**
 * Plug in a custom email transport (e.g. Nodemailer, Resend, or test stub).
 * Must expose an async `send({ to, subject, text, html, metadata })` method.
 */
export function setEmailTransport(transport) {
  if (!transport || typeof transport.send !== 'function') {
    throw new Error('Email transport must provide an async send() method');
  }
  activeEmailTransport = transport;
}

export function getEmailTransport() {
  return activeEmailTransport;
}

export function buildNotificationContent(subscription, normalizedRenewalDate, daysBefore) {
  const amount = Number(subscription.amount ?? 0).toFixed(2);
  const currency = subscription.currency || 'USD';
  const dateLabel = normalizedRenewalDate.toISOString().slice(0, 10);
  const title = `Upcoming renewal: ${subscription.name}`;
  const message = `${subscription.name} (${currency} ${amount}) is scheduled to renew on ${dateLabel} (within ${daysBefore} day${daysBefore === 1 ? '' : 's'}).`;

  return { title, message };
}

/**
 * Dispatch a single renewal notification for a given channel and record its
 * outcome in NotificationLog. Never throws on delivery failure; returns the
 * persisted log outcome instead so batch processing continues safely.
 */
export async function dispatchNotification({
  userId,
  subscription,
  channel,
  daysBefore = 3,
  recipientEmail = null,
  emailTransport = activeEmailTransport,
  maxAttempts = 3,
}) {
  const normalizedDate = normalizeRenewalDate(subscription.renewalDate);
  const { title, message } = buildNotificationContent(subscription, normalizedDate, daysBefore);

  const filter = {
    userId,
    subscriptionId: subscription._id,
    renewalDate: normalizedDate,
    channel,
  };

  let log;
  try {
    log = await NotificationLog.findOneAndUpdate(
      filter,
      {
        $setOnInsert: {
          userId,
          subscriptionId: subscription._id,
          channel,
          renewalDate: normalizedDate,
          status: 'PENDING',
          attempts: 0,
          lastError: null,
          title,
          message,
          metadata: {
            subscriptionName: subscription.name,
            amount: subscription.amount,
            currency: subscription.currency || 'USD',
            daysBefore,
          },
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
  } catch (err) {
    // Handle rare concurrent upsert race on the unique compound index
    if (err?.code === 11000) {
      log = await NotificationLog.findOne(filter);
    } else {
      throw err;
    }
  }

  if (log.status === 'SENT') {
    return { action: 'skipped_already_sent', log };
  }

  if (log.status === 'FAILED' && log.attempts >= maxAttempts) {
    return { action: 'skipped_max_attempts', log };
  }

  const nextAttempts = (log.attempts || 0) + 1;

  try {
    if (channel === 'in-app') {
      log.status = 'SENT';
      log.attempts = nextAttempts;
      log.lastError = null;
      log.sentAt = new Date();
      log.title = title;
      log.message = message;
      await log.save();
      return { action: 'sent', log };
    }

    if (channel === 'email') {
      await emailTransport.send({
        to: recipientEmail,
        subject: title,
        text: message,
        metadata: {
          userId,
          subscriptionId: String(subscription._id),
          renewalDate: normalizedDate.toISOString(),
        },
      });

      log.status = 'SENT';
      log.attempts = nextAttempts;
      log.lastError = null;
      log.sentAt = new Date();
      log.title = title;
      log.message = message;
      await log.save();
      return { action: 'sent', log };
    }

    throw new Error(`Unsupported notification channel: ${channel}`);
  } catch (err) {
    log.status = 'FAILED';
    log.attempts = nextAttempts;
    log.lastError = err instanceof Error ? err.message : String(err);
    await log.save();
    return { action: 'failed', log };
  }
}
