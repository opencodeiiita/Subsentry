import { NOTIFICATION_CHANNELS } from '../models/NotificationLog.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

let customEmailTransport = null;

const startOfLocalDay = (date) => {
  const copy = new Date(date);
  copy.setHours(0, 0, 0, 0);
  return copy;
};

/**
 * Formats subject, title, and body text for a renewal reminder notification.
 */
export function buildRenewalNotificationContent(subscription, referenceDate = new Date()) {
  const today = startOfLocalDay(referenceDate);
  const renewalDay = startOfLocalDay(subscription.renewalDate);
  const daysUntil = Math.max(0, Math.round((renewalDay - today) / MS_PER_DAY));

  const timingLabel =
    daysUntil === 0 ? 'today' : daysUntil === 1 ? 'tomorrow' : `in ${daysUntil} days`;
  const formattedDate = new Date(subscription.renewalDate).toISOString().slice(0, 10);
  const amount = Number(subscription.amount ?? 0).toFixed(2);
  const currency = subscription.currency || 'USD';

  const title = `${subscription.name} renews ${timingLabel}`;
  const message = `Your ${subscription.name} subscription (${amount} ${currency}) renews on ${formattedDate}.`;

  return {
    daysUntil,
    title,
    subject: `SubSentry Alert: ${title}`,
    message,
  };
}

/**
 * Creates an HTTP-based Resend email transport using built-in fetch.
 */
export function createResendTransport({
  apiKey = process.env.RESEND_API_KEY,
  from = process.env.EMAIL_FROM || 'SubSentry <alerts@subsentry.app>',
  fetchFn = globalThis.fetch,
} = {}) {
  return async ({ to, subject, text }) => {
    if (!apiKey) {
      throw new Error('RESEND_API_KEY is not configured');
    }
    if (!to) {
      throw new Error('Recipient email address is required for Resend transport');
    }
    const response = await fetchFn('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ from, to, subject, text }),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(`Resend request failed (${response.status}): ${errorText || response.statusText}`);
    }

    return response.json();
  };
}

/**
 * Safe fallback email transport used in dev/test when no external provider is configured.
 */
export const devConsoleEmailTransport = async ({ to, subject, userId, subscriptionId }) => {
  if (process.env.NODE_ENV !== 'test') {
    console.info(
      `[NotificationDevMailer] user=${userId} subscription=${subscriptionId} to=${to || 'n/a'} subject="${subject}"`
    );
  }
  return {
    accepted: true,
    provider: 'dev-console',
    messageId: `dev-${subscriptionId}-${Date.now()}`,
  };
};

export function setEmailTransport(transport) {
  customEmailTransport = transport;
}

export function resetEmailTransport() {
  customEmailTransport = null;
}

function resolveEmailTransport(overrideTransport) {
  if (overrideTransport) return overrideTransport;
  if (customEmailTransport) return customEmailTransport;
  if (process.env.RESEND_API_KEY) return createResendTransport();
  return devConsoleEmailTransport;
}

async function sendWithTransport(transport, payload) {
  if (typeof transport === 'function') {
    return transport(payload);
  }
  if (transport && typeof transport.sendMail === 'function') {
    return transport.sendMail(payload);
  }
  throw new Error('Invalid email transport: expected a function or object with sendMail()');
}

/**
 * Dispatches one renewal notification through either the in-app store or email transport.
 * Returns normalized metadata to persist on the corresponding NotificationLog document.
 */
export async function dispatchNotification({
  userId,
  channel,
  subscription,
  recipientEmail = null,
  emailTransport = null,
  now = new Date(),
}) {
  const content = buildRenewalNotificationContent(subscription, now);

  if (channel === NOTIFICATION_CHANNELS.IN_APP) {
    return {
      channel,
      title: content.title,
      message: content.message,
      providerResult: { stored: true },
    };
  }

  if (channel === NOTIFICATION_CHANNELS.EMAIL) {
    const transport = resolveEmailTransport(emailTransport);
    const providerResult = await sendWithTransport(transport, {
      userId,
      subscriptionId: String(subscription._id),
      to: recipientEmail,
      subject: content.subject,
      text: content.message,
    });

    return {
      channel,
      title: content.title,
      message: content.message,
      providerResult,
    };
  }

  throw new Error(`Unsupported notification channel: ${channel}`);
}
