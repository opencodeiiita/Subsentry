import { GmailToken } from '../models/GmailToken.js';
import {
    searchEmails,
    getEmailMetadata,
    refreshAccessToken,
    encryptToken,
    reencryptIfNeeded,
} from '../config/gmail.config.js';

/**
 * Email Fetcher Service
 * Fetches subscription-related emails with date-range filtering,
 * cursor pagination, bounded exponential-backoff retries, and clear
 * revoked-token handling.
 */

const SUBSCRIPTION_KEYWORDS = [
    'invoice',
    'subscription',
    'renewal',
    'payment',
    'receipt',
    'billing',
];

const METADATA_BATCH_CONCURRENCY = 5;
const MIN_DAYS_BACK = 1;
const MAX_DAYS_BACK = 3650;
const MIN_MAX_RESULTS = 1;
const MAX_MAX_RESULTS = 100;

export class GmailAuthRevokedError extends Error {
    constructor(message = 'Gmail access was revoked or expired. Please reconnect your Gmail account.') {
        super(message);
        this.name = 'GmailAuthRevokedError';
        this.code = 'GMAIL_TOKEN_REVOKED';
        this.status = 401;
        this.needsReconnect = true;
    }
}

export class GmailRateLimitError extends Error {
    constructor(message = 'Gmail rate limit exceeded. Please try again shortly.', retryAfter = 60) {
        super(message);
        this.name = 'GmailRateLimitError';
        this.code = 'GMAIL_RATE_LIMITED';
        this.status = 429;
        this.retryAfter = retryAfter;
    }
}

/**
 * Extract HTTP-like status code from googleapis / Gaxios / custom errors.
 */
const getErrorStatus = (error) => {
    const raw =
        error?.code ??
        error?.status ??
        error?.response?.status ??
        error?.response?.data?.error?.code;
    const numeric = Number(raw);
    return Number.isFinite(numeric) ? numeric : null;
};

/**
 * Detect revoked or permanently invalid Google OAuth tokens.
 */
export const isRevokedTokenError = (error) => {
    if (!error) return false;
    if (error instanceof GmailAuthRevokedError) return true;

    const status = getErrorStatus(error);
    const msg = [
        error?.message,
        error?.response?.data?.error,
        error?.response?.data?.error_description,
        error?.response?.data?.error?.message,
    ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();

    if (
        msg.includes('invalid_grant') ||
        msg.includes('token has been expired or revoked') ||
        msg.includes('token has been revoked') ||
        msg.includes('invalid encrypted token') ||
        msg.includes('unsupported state') ||
        msg.includes('failed to decrypt token')
    ) {
        return true;
    }

    return status === 401 && !msg.includes('invalid credentials');
};

/**
 * Detect transient Gmail API errors eligible for bounded exponential backoff.
 */
export const isTransientGmailError = (error) => {
    if (!error || isRevokedTokenError(error)) return false;

    const status = getErrorStatus(error);
    if (status === 429 || (status !== null && status >= 500 && status <= 599)) {
        return true;
    }

    const msg = [
        error?.message,
        error?.response?.data?.error?.message,
        ...(Array.isArray(error?.errors) ? error.errors.map((e) => e?.reason) : []),
    ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();

    return (
        msg.includes('rate limit') ||
        msg.includes('ratelimitexceeded') ||
        msg.includes('userratelimitexceeded') ||
        msg.includes('quota exceeded') ||
        msg.includes('backend error') ||
        msg.includes('backenderror') ||
        msg.includes('econnreset') ||
        msg.includes('etimedout') ||
        msg.includes('socket hang up')
    );
};

const parseRetryAfterMs = (error, maxDelayMs) => {
    const header =
        error?.response?.headers?.['retry-after'] ??
        error?.response?.headers?.['Retry-After'];
    if (header === undefined || header === null) return null;

    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds > 0) {
        return Math.min(seconds * 1000, maxDelayMs);
    }
    return null;
};

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Execute an async Gmail API call with bounded exponential backoff + jitter
 * on transient 429 / 5xx errors.
 */
export const withRetry = async (
    operation,
    {
        maxRetries = 3,
        baseDelayMs = 250,
        maxDelayMs = 4000,
        sleepFn = defaultSleep,
        jitterFn = () => Math.floor(Math.random() * 100),
    } = {}
) => {
    let lastError;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            return await operation();
        } catch (error) {
            lastError = error;

            if (!isTransientGmailError(error) || attempt === maxRetries) {
                if (getErrorStatus(error) === 429 || error?.message?.toLowerCase().includes('rate limit')) {
                    const retryAfterMs = parseRetryAfterMs(error, 60000);
                    throw new GmailRateLimitError(
                        'Gmail rate limit exceeded. Please wait and resume sync.',
                        retryAfterMs ? Math.ceil(retryAfterMs / 1000) : 60
                    );
                }
                throw error;
            }

            const retryAfterMs = parseRetryAfterMs(error, maxDelayMs);
            const expDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
            const delayMs = retryAfterMs ?? Math.min(maxDelayMs, expDelay + jitterFn());
            await sleepFn(delayMs);
        }
    }

    throw lastError;
};

/**
 * Validate and normalize `daysBack` parameter.
 * Returns null if omitted; throws an Error with status 400 on invalid input.
 */
export const normalizeDaysBack = (rawDaysBack) => {
    if (rawDaysBack === undefined || rawDaysBack === null || rawDaysBack === '') {
        return null;
    }

    const parsed = Number(rawDaysBack);
    if (!Number.isInteger(parsed) || parsed < MIN_DAYS_BACK || parsed > MAX_DAYS_BACK) {
        const err = new Error(
            `daysBack must be an integer between ${MIN_DAYS_BACK} and ${MAX_DAYS_BACK}`
        );
        err.status = 400;
        throw err;
    }
    return parsed;
};

/**
 * Build Gmail search query from keywords and optional `daysBack` window.
 * Uses UTC `after:YYYY/MM/DD` so overlapping re-scans stay deterministic.
 */
const buildSearchQuery = (
    keywords = SUBSCRIPTION_KEYWORDS,
    daysBack = null,
    now = new Date()
) => {
    const safeKeywords = Array.isArray(keywords) && keywords.length > 0
        ? keywords.filter((k) => typeof k === 'string' && k.trim()).map((k) => k.trim())
        : SUBSCRIPTION_KEYWORDS;

    const keywordClause = safeKeywords.map((k) => `(${k})`).join(' OR ');
    const validDays = normalizeDaysBack(daysBack);

    if (validDays === null) {
        return keywordClause;
    }

    const cutoff = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    cutoff.setUTCDate(cutoff.getUTCDate() - validDays);
    const yyyy = cutoff.getUTCFullYear();
    const mm = String(cutoff.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(cutoff.getUTCDate()).padStart(2, '0');

    return `(${keywordClause}) after:${yyyy}/${mm}/${dd}`;
};

/**
 * Get valid access token for user, refreshing if needed.
 * Deletes stale token and throws GmailAuthRevokedError if revoked/corrupted.
 */
const getValidAccessToken = async (userId, forceRefresh = false) => {
    const gmailToken = await GmailToken.findOne({ userId });

    if (!gmailToken) {
        throw new Error('Gmail not connected');
    }

    const invalidateToken = async (reason) => {
        await GmailToken.deleteOne({ userId });
        throw new GmailAuthRevokedError(
            reason || 'Stored Gmail token is invalid or revoked. Please reconnect Gmail.'
        );
    };

    try {
        const refresh = reencryptIfNeeded(gmailToken.refreshToken);
        if (refresh.rotated) gmailToken.refreshToken = refresh.encryptedToken;
    } catch (error) {
        if (isRevokedTokenError(error)) {
            return invalidateToken('Stored Gmail token is invalid. Please reconnect Gmail.');
        }
        throw error;
    }

    // Check if token is expired (with 5 minute buffer)
    const bufferMs = 5 * 60 * 1000;
    const isExpired =
        forceRefresh ||
        new Date() > new Date(new Date(gmailToken.expiresAt).getTime() - bufferMs);

    if (isExpired) {
        let newTokens;
        try {
            newTokens = await refreshAccessToken(gmailToken.refreshToken);
        } catch (error) {
            if (isRevokedTokenError(error)) {
                return invalidateToken(
                    'Gmail access was revoked or expired. Please reconnect your Gmail account.'
                );
            }
            throw error;
        }

        gmailToken.accessToken = encryptToken(newTokens.access_token);
        gmailToken.expiresAt = new Date(newTokens.expiry_date || Date.now() + 3600 * 1000);
        await gmailToken.save();

        return { accessToken: newTokens.access_token, gmailToken };
    }

    let accessToken;
    try {
        const result = reencryptIfNeeded(gmailToken.accessToken);
        accessToken = result.plaintext;
        if (result.rotated) gmailToken.accessToken = result.encryptedToken;
        if (gmailToken.isModified()) await gmailToken.save();
    } catch (error) {
        if (isRevokedTokenError(error)) {
            return invalidateToken('Stored Gmail token is invalid. Please reconnect Gmail.');
        }
        throw error;
    }

    return { accessToken, gmailToken };
};

/**
 * Fetch subscription-related emails with optional date window, pagination,
 * and retry-safe metadata retrieval.
 */
export const fetchTransactionalEmails = async (userId, options = {}) => {
    const {
        maxResults = 20,
        pageToken = null,
        keywords = SUBSCRIPTION_KEYWORDS,
        daysBack = null,
        retryOptions = {},
        now = new Date(),
    } = options;

    const clampedMaxResults = Math.min(
        Math.max(parseInt(maxResults, 10) || 20, MIN_MAX_RESULTS),
        MAX_MAX_RESULTS
    );
    const normalizedDaysBack = normalizeDaysBack(daysBack);
    const query = buildSearchQuery(keywords, normalizedDaysBack, now);

    const performSearch = async (forceRefresh = false) => {
        const { accessToken } = await getValidAccessToken(userId, forceRefresh);
        const searchResult = await withRetry(
            () => searchEmails(accessToken, query, clampedMaxResults, pageToken || null),
            retryOptions
        );
        return { accessToken, searchResult };
    };

    let accessToken;
    let searchResult;

    try {
        const result = await performSearch(false);
        accessToken = result.accessToken;
        searchResult = result.searchResult;
    } catch (error) {
        if (isRevokedTokenError(error)) {
            await GmailToken.deleteOne({ userId });
            throw new GmailAuthRevokedError(
                'Gmail access was revoked or expired. Please reconnect your Gmail account.'
            );
        }

        const isInvalidCreds =
            error?.message?.toLowerCase().includes('invalid credentials') ||
            getErrorStatus(error) === 401;

        if (isInvalidCreds) {
            try {
                const result = await performSearch(true);
                accessToken = result.accessToken;
                searchResult = result.searchResult;
            } catch (retryErr) {
                if (isRevokedTokenError(retryErr) || getErrorStatus(retryErr) === 401) {
                    await GmailToken.deleteOne({ userId });
                    throw new GmailAuthRevokedError(
                        'Gmail access was revoked or expired. Please reconnect your Gmail account.'
                    );
                }
                throw retryErr;
            }
        } else {
            throw error;
        }
    }

    const messages = searchResult.messages || [];
    if (messages.length === 0) {
        return {
            emails: [],
            nextPageToken: null,
            totalEstimate: 0,
            scannedCount: 0,
            failedCount: 0,
            daysBack: normalizedDaysBack,
            query,
            message: 'No subscription-related emails found',
        };
    }

    // Fetch metadata in small concurrent batches to avoid bursty 429 rate limits
    const validEmails = [];
    let failedCount = 0;

    for (let i = 0; i < messages.length; i += METADATA_BATCH_CONCURRENCY) {
        const batch = messages.slice(i, i + METADATA_BATCH_CONCURRENCY);
        const batchResults = await Promise.all(
            batch.map(async (msg) => {
                try {
                    return await withRetry(
                        () => getEmailMetadata(accessToken, msg.id),
                        retryOptions
                    );
                } catch (error) {
                    if (isRevokedTokenError(error)) {
                        throw error;
                    }
                    failedCount++;
                    return null;
                }
            })
        );

        for (const email of batchResults) {
            if (email !== null) validEmails.push(email);
        }
    }

    return {
        emails: validEmails,
        nextPageToken: searchResult.nextPageToken || null,
        totalEstimate: searchResult.resultSizeEstimate || validEmails.length,
        scannedCount: messages.length,
        failedCount,
        daysBack: normalizedDaysBack,
        query,
    };
};

export { SUBSCRIPTION_KEYWORDS, buildSearchQuery };
