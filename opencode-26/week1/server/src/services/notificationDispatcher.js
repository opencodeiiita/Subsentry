import { GmailToken } from '../models/GmailToken.js';
import { NOTIFICATION_CHANNELS } from '../models/NotificationLog.js';

/**
 * Formats a user-facing notification payload for an upcoming subscription renewal.
 */
export function formatRenewalNotification(subscription, { now = new Date() } = {}) {
    const renewal = new Date(subscription.renewalDate);
    const msPerDay = 24 * 60 * 60 * 1000;
    const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const renewalUtc = Date.UTC(renewal.getUTCFullYear(), renewal.getUTCMonth(), renewal.getUTCDate());
    const daysUntil = Math.max(0, Math.round((renewalUtc - todayUtc) / msPerDay));

    const whenLabel =
        daysUntil === 0 ? 'today' : daysUntil === 1 ? 'tomorrow' : `in ${daysUntil} days`;
    const formattedDate = renewal.toISOString().slice(0, 10);
    const currency = subscription.currency || 'USD';
    const amount = Number(subscription.amount ?? 0).toFixed(2);

    const title = `${subscription.name} renews ${whenLabel}`;
    const message = `Your ${subscription.name} subscription (${currency} ${amount}) renews on ${formattedDate}.`;
    const subject = `[SubSentry] Reminder: ${title}`;
    const text = `${message}\n\nManage your alert preferences in SubSentry settings.`;

    return { title, message, subject, text, daysUntil };
}

/**
 * Safe development/test email transport that records deliveries without external SMTP calls.
 */
export function createConsoleEmailTransport({ logger = console } = {}) {
    const sentMessages = [];

    return {
        name: 'console',
        sentMessages,
        async send({ to, subject, text, userId, subscriptionId }) {
            const entry = {
                to,
                subject,
                text,
                userId,
                subscriptionId: String(subscriptionId),
                sentAt: new Date(),
            };
            sentMessages.push(entry);

            if (process.env.NODE_ENV !== 'test' && logger?.info) {
                logger.info(`[NotificationDispatcher:email] to=${to} subject="${subject}"`);
            }

            return { provider: 'console', messageId: `dev-${Date.now()}-${sentMessages.length}` };
        },
    };
}

/**
 * Resend HTTP API email transport using native fetch (configured via RESEND_API_KEY).
 */
export function createResendEmailTransport({
    apiKey = process.env.RESEND_API_KEY,
    from = process.env.RESEND_FROM_EMAIL || 'SubSentry <alerts@subsentry.app>',
    fetchImpl = globalThis.fetch,
} = {}) {
    return {
        name: 'resend',
        async send({ to, subject, text }) {
            if (!apiKey) {
                throw new Error('RESEND_API_KEY is not configured');
            }
            if (!to) {
                throw new Error('Recipient email address is required');
            }

            const response = await fetchImpl('https://api.resend.com/emails', {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({ from, to: [to], subject, text }),
            });

            if (!response.ok) {
                const detail = await response.text().catch(() => '');
                throw new Error(`Resend API failed (${response.status}): ${detail || response.statusText}`);
            }

            const body = await response.json().catch(() => ({}));
            return { provider: 'resend', messageId: body.id || null };
        },
    };
}

/**
 * In-memory/hookable in-app delivery store. Persistent feed records live in NotificationLog.
 */
export function createInAppStore() {
    const items = [];

    return {
        items,
        async deliver({ logId, userId, subscriptionId, renewalDate, title, message }) {
            const record = {
                id: String(logId),
                userId,
                subscriptionId: String(subscriptionId),
                renewalDate,
                title,
                message,
                deliveredAt: new Date(),
            };
            items.push(record);
            return record;
        },
    };
}

export function getDefaultEmailTransport() {
    if (process.env.RESEND_API_KEY) {
        return createResendEmailTransport();
    }
    return createConsoleEmailTransport();
}

/**
 * Looks up a recipient email address from connected GmailToken records, falling back in dev.
 */
export async function defaultResolveUserEmail(userId, { allowFallback = true } = {}) {
    const tokenDoc = await GmailToken.findOne({ userId }).select('email').lean();
    if (tokenDoc?.email) {
        return tokenDoc.email;
    }
    if (process.env.ALERT_FALLBACK_EMAIL) {
        return process.env.ALERT_FALLBACK_EMAIL;
    }
    if (allowFallback) {
        return `${userId}@subsentry.local`;
    }
    return null;
}

/**
 * Creates a notification dispatcher supporting both in-app and pluggable email delivery.
 */
export function createNotificationDispatcher({
    emailTransport = getDefaultEmailTransport(),
    inAppStore = createInAppStore(),
    resolveUserEmail,
} = {}) {
    const isRealExternalEmail = emailTransport?.name === 'resend';
    const resolveEmail =
        resolveUserEmail ||
        ((userId) => defaultResolveUserEmail(userId, { allowFallback: !isRealExternalEmail }));

    const sendEmail = async (payload) => {
        if (typeof emailTransport === 'function') {
            return emailTransport(payload);
        }
        return emailTransport.send(payload);
    };

    return {
        emailTransport,
        inAppStore,
        async dispatch({ logId, userId, subscription, channel, now = new Date() }) {
            const formatted = formatRenewalNotification(subscription, { now });

            if (channel === NOTIFICATION_CHANNELS.IN_APP) {
                const receipt = await inAppStore.deliver({
                    logId,
                    userId,
                    subscriptionId: subscription._id,
                    renewalDate: subscription.renewalDate,
                    title: formatted.title,
                    message: formatted.message,
                });
                return { channel, ...formatted, receipt };
            }

            if (channel === NOTIFICATION_CHANNELS.EMAIL) {
                const to = await resolveEmail(userId, subscription);
                if (!to) {
                    throw new Error(`No recipient email available for user ${userId}`);
                }
                const receipt = await sendEmail({
                    to,
                    subject: formatted.subject,
                    text: formatted.text,
                    userId,
                    subscriptionId: subscription._id,
                    renewalDate: subscription.renewalDate,
                    logId,
                });
                return { channel, ...formatted, receipt };
            }

            throw new Error(`Unsupported notification channel: ${channel}`);
        },
    };
}
