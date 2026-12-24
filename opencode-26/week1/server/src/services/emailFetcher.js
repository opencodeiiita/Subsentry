import { GmailToken } from '../models/GmailToken.js';
import {
    searchEmails,
    getEmailMetadata,
    refreshAccessToken,
    encryptToken,
    reencryptIfNeeded,
} from '../config/gmail.config.js';
import { GmailReconnectError, gmailStatus, isRevoked, isTransient, withBackoff } from './gmailRetry.js';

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

const METADATA_BATCH_SIZE = 10;

/**
 * Build Gmail search query from keywords
 * Uses OR to match any keyword
 */
const buildSearchQuery = (keywords = SUBSCRIPTION_KEYWORDS, daysBack = null) => {
    const query = keywords.map(k => `(${k})`).join(' OR ');
    return daysBack ? `(${query}) newer_than:${daysBack}d` : query;
};

// Keep the record so the account still shows as needing a reconnect after a reload.
// Matching on the refresh token avoids flagging a connection the user has just renewed.
export const markNeedsReconnect = ({ _id, refreshToken }) =>
    GmailToken.updateOne({ _id, refreshToken }, { needsReconnect: true });

const rejectConnection = async (connection, error) => {
    if (!isRevoked(error)) throw error;
    await markNeedsReconnect(connection);
    throw new GmailReconnectError();
};

/**
 * Get valid access token for user, refreshing if needed
 * @param {string} userId - User ID
 * @param {boolean} forceRefresh - Force token refresh
 * @returns {Object} - { accessToken, gmailToken }
 */
const getValidAccessToken = async (userId, forceRefresh = false) => {
    const gmailToken = await GmailToken.findOne({ userId });

    if (!gmailToken) {
        throw new Error('Gmail not connected');
    }

    if (gmailToken.needsReconnect) throw new GmailReconnectError();
    const connection = { _id: gmailToken._id, refreshToken: gmailToken.refreshToken };

    // Save both tokens together after refreshing or reading the access token.
    try {
        const refresh = reencryptIfNeeded(gmailToken.refreshToken);
        if (refresh.rotated) gmailToken.refreshToken = refresh.encryptedToken;
    } catch (error) {
        return rejectConnection(connection, error);
    }

    // Check if token is expired (with 5 minute buffer)
    const bufferMs = 5 * 60 * 1000; // 5 minutes
    const isExpired = forceRefresh || new Date() > new Date(new Date(gmailToken.expiresAt).getTime() - bufferMs);

    console.log('[Gmail] Token check:', {
        expiresAt: gmailToken.expiresAt,
        isExpired,
        forceRefresh,
        now: new Date().toISOString()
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

        // Update stored token
        gmailToken.accessToken = encryptToken(newTokens.access_token);
        // Fix: expiry_date is already a timestamp, not duration
        gmailToken.expiresAt = new Date(newTokens.expiry_date || Date.now() + 3600 * 1000);
        await gmailToken.save();

        console.log('[Gmail] Token refreshed, new expiry:', gmailToken.expiresAt);
        return { accessToken: newTokens.access_token, gmailToken };
    }

    // Decrypt and lazily re-encrypt if stored under a previous key or legacy format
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
 * Fetch subscription-related emails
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
        maxResults = 20,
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
