import { GmailToken } from '../models/GmailToken.js';
import { IgnoredEmail } from '../models/IgnoredEmail.js';
import { SubscriptionCandidate } from '../models/SubscriptionCandidate.js';
import {
    searchEmails,
    getEmailMetadata,
    refreshAccessToken,
    encryptToken,
    reencryptIfNeeded,
} from '../config/gmail.config.js';
import { GmailReconnectError, gmailStatus, isRevoked, isTransient, withBackoff } from './gmailRetry.js';

export class GmailFetchError extends Error {
    constructor(message, { status = 500, code = 'GMAIL_FETCH_ERROR', reconnectRequired = false } = {}) {
        super(message);
        this.name = 'GmailFetchError';
        this.status = status;
        this.code = code;
        this.reconnectRequired = reconnectRequired;
    }
}

/**
 * Email Fetcher Service
 * Fetches subscription-related emails using bounded date-range queries,
 * pagination cursors, exponential backoff for transient failures, and
 * revoked-token cleanup.
 */

const SUBSCRIPTION_KEYWORDS = [
    'invoice',
    'subscription',
    'renewal',
    'payment',
    'receipt',
    'billing',
];

const METADATA_BATCH_SIZE = 10;
const DEFAULT_MAX_RESULTS = 20;

/**
 * Build Gmail search query from keywords
 * Uses OR to match any keyword, optionally limited to the last `daysBack` days
 */
// Keep the record so the account still shows as needing a reconnect after a reload.
// Matching on the refresh token avoids flagging a connection the user has just renewed.
export const markNeedsReconnect = ({ _id, refreshToken }) =>
    GmailToken.updateOne({ _id, refreshToken }, { needsReconnect: true });

const rejectConnection = async (connection, error) => {
    if (!isRevoked(error)) throw error;
    await markNeedsReconnect(connection);
    throw new GmailReconnectError();
};

// Update only the connection that was read. If the user has reconnected since, maybe with another
// Gmail account, a slow request must not overwrite or revoke the new connection.
const updateConnection = (connection, update) =>
    GmailToken.updateOne({ _id: connection._id, connectedAt: connection.connectedAt }, update);

/** Erase the dead tokens. The connection stays without them, so the user keeps being asked to reconnect. */
const requireReconnect = async (connection, cause) => {
    const { matchedCount } = await updateConnection(connection, {
        $unset: { accessToken: 1, refreshToken: 1 },
    });
    throw new GmailError(matchedCount ? 'GMAIL_RECONNECT_REQUIRED' : 'GMAIL_UNAVAILABLE', { cause });
};

const isUnreadableToken = (error) =>
    ['Invalid encrypted token', 'Unsupported state', 'Failed to decrypt token']
        .some((text) => error?.message?.includes(text));

/**
 * Executes an async Gmail operation with bounded exponential backoff on 429 / 5xx errors.
 */
export const withRetry = async (
    operation,
    {
        maxRetries = 3,
        baseDelayMs = 250,
        maxDelayMs = 4000,
        sleep = defaultSleep,
    } = {}
) => {
    let attempt = 0;

    while (true) {
        try {
            return await operation(attempt);
        } catch (error) {
            if (!isTransientGmailError(error) || attempt >= maxRetries) {
                throw error;
            }

            const expDelay = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt));
            const retryAfterMs = getRetryAfterMs(error);
            const delayMs = retryAfterMs !== null ? Math.min(maxDelayMs, Math.max(expDelay, retryAfterMs)) : expDelay;

            attempt += 1;
            await sleep(delayMs, attempt, error);
        }
    }
};

const MAX_SYNC_DAYS_BACK = 365;

/**
 * Normalizes and validates daysBack input. Returns null when omitted.
 */
export const normalizeDaysBack = (daysBack) => {
    if (daysBack === undefined || daysBack === null || daysBack === '') {
        return null;
    }
    const parsed = Number.parseInt(String(daysBack), 10);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > MAX_SYNC_DAYS_BACK || String(daysBack).trim() !== String(parsed)) {
        throw new GmailFetchError(
            `daysBack must be an integer between 1 and ${MAX_SYNC_DAYS_BACK}`,
            { status: 400, code: 'INVALID_DAYS_BACK' }
        );
    }
    return parsed;
};

/**
 * Build Gmail search query from keywords and optional lookback window (daysBack).
 */
const buildSearchQuery = (keywords = SUBSCRIPTION_KEYWORDS, options = null) => {
    const daysBack = options && typeof options === 'object' ? options.daysBack : options;
    const cleanKeywords = (Array.isArray(keywords) && keywords.length > 0 ? keywords : SUBSCRIPTION_KEYWORDS)
        .map((k) => String(k).trim())
        .filter(Boolean);

    const keywordClause = cleanKeywords.map((k) => `(${k})`).join(' OR ');
    const normalizedDays = normalizeDaysBack(daysBack);

    if (normalizedDays !== null) {
        return `(${keywordClause}) newer_than:${normalizedDays}d`;
    }
    return keywordClause;
};

/**
 * Get valid access token for user, refreshing if needed and clearing revoked tokens.
 */
const getValidAccessToken = async (userId, forceRefresh = false, retryOptions = {}) => {
    const gmailToken = await GmailToken.findOne({ userId });

    if (!gmailToken) {
        throw new GmailFetchError('Gmail not connected', {
            status: 400,
            code: 'GMAIL_NOT_CONNECTED',
            reconnectRequired: true,
        });
    }

    if (gmailToken.needsReconnect) throw new GmailReconnectError();
    const connection = { _id: gmailToken._id, refreshToken: gmailToken.refreshToken };

    try {
        const refresh = reencryptIfNeeded(gmailToken.refreshToken);
        if (refresh.rotated) gmailToken.refreshToken = refresh.encryptedToken;
    } catch (error) {
        return rejectConnection(connection, error);
    }

    const bufferMs = 5 * 60 * 1000;
    const isExpired = forceRefresh || new Date() > new Date(new Date(gmailToken.expiresAt).getTime() - bufferMs);

    console.log('[Gmail] Token check:', {
        expiresAt: gmailToken.expiresAt,
        isExpired,
        forceRefresh,
        now: new Date().toISOString(),
    });

    if (isExpired || forceRefresh) {
        console.log('[Gmail] Refreshing token...');
        let newTokens;
        try {
            // Refresh the token
            newTokens = await withBackoff(() => refreshAccessToken(gmailToken.refreshToken));
        } catch (error) {
            return rejectConnection(connection, error);
        }

        if (!newTokens?.access_token) {
            await markNeedsReconnect(connection);
            throw new GmailReconnectError();
        }

        gmailToken.accessToken = encryptToken(newTokens.access_token);
        gmailToken.expiresAt = new Date(newTokens.expiry_date || Date.now() + 3600 * 1000);
        await gmailToken.save();

        console.log('[Gmail] Token refreshed, new expiry:', gmailToken.expiresAt);
        return { accessToken: newTokens.access_token, gmailToken };
    }

    let accessToken;
    try {
        const result = reencryptIfNeeded(gmailToken.accessToken);
        accessToken = result.plaintext;
        if (result.rotated) gmailToken.accessToken = result.encryptedToken;
        if (gmailToken.isModified()) await gmailToken.save();
    } catch (error) {
        return rejectConnection(connection, error);
    }

    return { accessToken, gmailToken };
};

const fetchMetadata = async (accessToken, messages) => {
    const emails = [];
    let failedCount = 0;

    for (let i = 0; i < messages.length; i += METADATA_BATCH_SIZE) {
        const batch = messages.slice(i, i + METADATA_BATCH_SIZE);
        const results = await Promise.allSettled(
            batch.map(({ id }) => withBackoff(() => getEmailMetadata(accessToken, id)))
        );
        for (const { status, value, reason } of results) {
            if (status === 'fulfilled') emails.push(value);
            else if (isTransient(reason) || gmailStatus(reason) === 401) throw reason;
            else failedCount += 1;
        }
    }

    return { emails, failedCount };
};

/**
 * Returns a function that runs Gmail requests with a valid access token. Temporary failures are
 * retried, and a rejected token is refreshed once before the user is asked to reconnect.
 */
const openMailbox = async (userId, deadline) => {
    let { accessToken, connection } = await getValidAccessToken(userId);
    let refreshed = false;

    const run = async (task) => {
        try {
            return await task(accessToken);
        } catch (error) {
            const rejected = statusOf(error) === 401;
            if (needsReconnect(error) || (rejected && refreshed)) return requireReconnect(connection, error);
            if (!rejected) throw error;

            refreshed = true;
            ({ accessToken, connection } = await getValidAccessToken(userId, true));
            return run(task);
        }
    };

    return (task) => withRetry(() => run(task), deadline);
};

/** Leave out emails that an earlier scan already handled, whatever it decided about them. */
const withoutProcessed = async (userId, messageIds) => {
    const filter = { userId, messageId: { $in: messageIds } };
    const [candidates, ignored] = await Promise.all([
        SubscriptionCandidate.distinct('messageId', filter),
        IgnoredEmail.distinct('messageId', filter),
    ]);
    const processed = new Set([...candidates, ...ignored]);
    return messageIds.filter((id) => !processed.has(id));
};

/**
 * Run an async task for every item, with at most `limit` running at the same time.
 */
const eachLimit = async (items, limit, task) => {
    const queue = items.values(); // shared, so each worker takes the next item
    const worker = async () => {
        for (const item of queue) await task(item);
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
};

/**
 * Download a page of emails. All of them share one wait when Gmail asks to slow down, and a
 * retry only requests the ones still missing.
 */
const downloadEmails = async (messageIds, callGmail, deadline) => {
    const emails = new Map(); // null for an email deleted since it was listed
    let failures = [];

    const downloadMissing = async (accessToken) => {
        let blocked = null; // a problem with the mailbox or quota, so the other requests would fail too
        failures = [];

        const missing = messageIds.filter((id) => !emails.has(id));
        await eachLimit(missing, DOWNLOADS_AT_ONCE, async (id) => {
            if (Date.now() > deadline) blocked ??= new GmailError('GMAIL_UNAVAILABLE');
            if (blocked || failures.length > MAX_UNREADABLE) return;
            try {
                emails.set(id, await getEmailMetadata(accessToken, id));
            } catch (error) {
                const status = statusOf(error);
                if (status === 404) emails.set(id, null);
                else if ([401, 403, 429].includes(status)) blocked ??= error;
                else failures.push(error);
            }
        });

        if (blocked || failures.length > 0) throw blocked || failures[0];
    };

    try {
        await callGmail(downloadMissing);
    } catch (error) {
        if (!failures.includes(error) || failures.length > MAX_UNREADABLE) throw error;
    }

    const found = messageIds.map((id) => emails.get(id)).filter(Boolean); // in Gmail's order
    return { emails: found, deletedCount: emails.size - found.length, unreadableCount: failures.length };
};

/**
 * Exact number of emails matching a query, or null if it can't be determined. Gmail only offers a
 * rough estimate, but listing bare IDs costs very little.
 */
const countMatches = async (accessToken, query, deadline) => {
    let total = 0;
    let pageToken = null;
    try {
        for (let page = 0; page < MAX_COUNT_PAGES && Date.now() < deadline; page += 1) {
            const result = await searchEmails(accessToken, query, COUNT_PAGE_SIZE, pageToken);
            total += result.messages.length;
            pageToken = result.nextPageToken;
            if (!pageToken) return total;
        }
    } catch {
        // The total is only used to show progress. The scan works without it.
    }
    return null;
};

/**
 * Fetch one page of subscription-related emails
 * @param {string} userId - User ID
 * @param {Object} options - Fetch options
 * @param {number} options.maxResults - Max emails to return (default 20)
 * @param {string} options.pageToken - Pagination token
 * @param {string[]} options.keywords - Custom keywords (optional)
 * @param {number} options.daysBack - Only look at emails from the last N days (optional)
 * @param {Function} options.findProcessedIds - Returns the message IDs that can be skipped (optional)
 */
export const fetchTransactionalEmails = async (userId, options = {}) => {
    const {
        maxResults = DEFAULT_MAX_RESULTS,
        pageToken = null,
        keywords = SUBSCRIPTION_KEYWORDS,
        daysBack = null,
        findProcessedIds = async () => [],
    } = options;

    const query = buildSearchQuery(keywords, daysBack);

    const fetchPage = async (forceRefresh = false) => {
        const { accessToken, gmailToken } = await getValidAccessToken(userId, forceRefresh);
        try {
            const page = await withBackoff(() => searchEmails(accessToken, query, maxResults, pageToken));
            const messages = page.messages ?? [];
            const processed = new Set(messages.length ? await findProcessedIds(messages.map(({ id }) => id)) : []);
            const { emails, failedCount } = await fetchMetadata(
                accessToken,
                messages.filter(({ id }) => !processed.has(id))
            );
            return {
                emails,
                nextPageToken: page.nextPageToken ?? null,
                totalEstimate: page.resultSizeEstimate ?? 0,
                scannedCount: messages.length,
                processedCount: processed.size,
                failedCount,
            };
        } catch (error) {
            if (gmailStatus(error) !== 401) throw error;
            if (!forceRefresh) return fetchPage(true);
            await markNeedsReconnect(gmailToken);
            throw new GmailReconnectError();
        }
    };

    const result = await fetchPage();
    return result.scannedCount ? result : { ...result, message: 'No subscription-related emails found' };
};

export { SUBSCRIPTION_KEYWORDS, buildSearchQuery };
