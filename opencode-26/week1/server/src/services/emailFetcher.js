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
import {
    GmailError, needsReconnect, PAGE_BUDGET_MS, statusOf, toGmailError, withRetry,
} from './gmailErrors.js';

/**
 * Email Fetcher Service
 * Fetches subscription-related emails using intelligent Gmail search queries
 */

// Keywords for finding subscription-related emails
const SUBSCRIPTION_KEYWORDS = [
    'invoice',
    'subscription',
    'renewal',
    'payment',
    'receipt',
    'billing',
];

// Gmail limits parallel requests per mailbox as well as the total.
const DOWNLOADS_AT_ONCE = 10;

// One or two emails that keep failing are reported and left for the next scan, so a single broken
// email can't block everything after it. More than that means Gmail itself is having trouble.
const MAX_UNREADABLE = 2;

const COUNT_PAGE_SIZE = 500;
const MAX_COUNT_PAGES = 10;

/**
 * Build Gmail search query from keywords
 * Uses OR to match any keyword, optionally limited to the last `daysBack` days
 */
const buildSearchQuery = (keywords = SUBSCRIPTION_KEYWORDS, daysBack = null) => {
    const anyKeyword = keywords.map(k => `(${k})`).join(' OR ');
    return daysBack ? `(${anyKeyword}) newer_than:${daysBack}d` : anyKeyword;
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
 * Get valid access token for user, refreshing if needed
 * @param {string} userId - User ID
 * @param {boolean} forceRefresh - Force token refresh
 * @returns {Object} - { accessToken, connection }
 */
export const getValidAccessToken = async (userId, forceRefresh = false) => {
    const connection = await GmailToken.findOne({ userId }).lean();

    if (!connection) throw new GmailError('GMAIL_NOT_CONNECTED');
    if (!connection.refreshToken) throw new GmailError('GMAIL_RECONNECT_REQUIRED');

    // Check if token is expired (with 5 minute buffer)
    const bufferMs = 5 * 60 * 1000; // 5 minutes
    const isExpired = forceRefresh || Date.now() > new Date(connection.expiresAt).getTime() - bufferMs;

    try {
        // Tokens stored under a previous key or legacy format are lazily re-encrypted
        const refreshToken = reencryptIfNeeded(connection.refreshToken);
        const changes = refreshToken.rotated ? { refreshToken: refreshToken.encryptedToken } : {};
        let accessToken;

        if (isExpired) {
            console.log('[Gmail] Refreshing token...');
            const newTokens = await refreshAccessToken(refreshToken.encryptedToken);
            accessToken = newTokens.access_token;
            changes.accessToken = encryptToken(accessToken);
            // expiry_date is already a timestamp, not duration
            changes.expiresAt = new Date(newTokens.expiry_date || Date.now() + 3600 * 1000);
        } else {
            const stored = reencryptIfNeeded(connection.accessToken);
            accessToken = stored.plaintext;
            if (stored.rotated) changes.accessToken = stored.encryptedToken;
        }

        // Save both tokens together after refreshing or reading the access token.
        if (Object.keys(changes).length > 0) await updateConnection(connection, { $set: changes });
        return { accessToken, connection };
    } catch (error) {
        if (needsReconnect(error)) return requireReconnect(connection, error);
        // Reconnecting fixes this, but so does restoring a wrong encryption key, so nothing is erased.
        if (isUnreadableToken(error)) throw new GmailError('GMAIL_RECONNECT_REQUIRED', { cause: error });

        // Any other rejection, such as a wrong client secret, is a problem on our side:
        // reconnecting would not help, so the connection is kept.
        const gmailError = toGmailError(error);
        if (gmailError === error && statusOf(error)) {
            console.error('[Gmail] Token refresh rejected:', error.message);
            throw new GmailError('GMAIL_UNAVAILABLE', { cause: error });
        }
        throw gmailError;
    }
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
 * @param {number} options.daysBack - Only emails from the last N days (optional)
 * @param {boolean} options.incremental - Skip emails an earlier scan already handled, and count
 *   all matching emails on the first page
 */
export const fetchTransactionalEmails = async (userId, options = {}) => {
    const {
        maxResults = 20,
        pageToken = null,
        keywords = SUBSCRIPTION_KEYWORDS,
        daysBack = null,
        incremental = false,
    } = options;

    const query = buildSearchQuery(keywords, daysBack);
    const deadline = Date.now() + PAGE_BUDGET_MS;
    const callGmail = await openMailbox(userId, deadline);

    let accessToken;
    let search;
    try {
        search = await callGmail((token) => {
            accessToken = token;
            return searchEmails(token, query, maxResults, pageToken);
        });
    } catch (error) {
        throw toGmailError(error, { pageToken });
    }

    const messageIds = (search.messages || []).map((message) => message.id);
    const nextPageToken = search.nextPageToken || null;

    const countTotal = async () => {
        if (!incremental || pageToken) return null;
        return nextPageToken ? countMatches(accessToken, query, deadline) : messageIds.length;
    };

    try {
        const newIds = incremental ? await withoutProcessed(userId, messageIds) : messageIds;
        const [download, totalCount] = await Promise.all([
            downloadEmails(newIds, callGmail, deadline),
            countTotal(),
        ]);

        return {
            ...download,
            nextPageToken,
            totalEstimate: search.resultSizeEstimate || 0,
            scannedCount: messageIds.length,
            alreadyProcessedCount: messageIds.length - newIds.length,
            totalCount,
        };
    } catch (error) {
        throw toGmailError(error);
    }
};

/** Remember emails that turned out not to be subscriptions, so later scans can skip them. */
export const rememberIgnoredEmails = async (userId, messageIds) => {
    try {
        const records = messageIds.map((messageId) => ({ userId, messageId }));
        await IgnoredEmail.insertMany(records, { ordered: false });
    } catch (error) {
        if (error.code !== 11000) throw error; // a parallel scan already stored it
    }
};

export { SUBSCRIPTION_KEYWORDS, buildSearchQuery };
