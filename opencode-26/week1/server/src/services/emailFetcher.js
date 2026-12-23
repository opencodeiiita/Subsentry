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

export const DEFAULT_SYNC_DAYS_BACK = 30;
export const MAX_SYNC_DAYS_BACK = 3650;
export const DEFAULT_MAX_RESULTS = 20;
export const MAX_PAGE_RESULTS = 100;

export class GmailFetchError extends Error {
    constructor(message, { status = 500, code = 'GMAIL_FETCH_ERROR', reconnectRequired = false, retryAfter = null, cause = null } = {}) {
        super(message);
        this.name = 'GmailFetchError';
        this.status = status;
        this.code = code;
        this.reconnectRequired = reconnectRequired;
        this.retryAfter = retryAfter;
        if (cause) {
            this.cause = cause;
        }
    }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const extractHttpStatus = (error) => {
    const candidates = [
        error?.status,
        error?.code,
        error?.response?.status,
        error?.cause?.status,
    ];
    for (const value of candidates) {
        const numeric = Number(value);
        if (Number.isInteger(numeric) && numeric >= 100 && numeric <= 599) {
            return numeric;
        }
    }
    return null;
};

const isRevokedOrUnauthorizedError = (error) => {
    const status = extractHttpStatus(error);
    const msg = String(error?.message || '').toLowerCase();
    const oauthErr = String(error?.response?.data?.error || error?.error || '').toLowerCase();

    if (oauthErr === 'invalid_grant' || msg.includes('invalid_grant')) {
        return true;
    }
    if (msg.includes('token has been expired or revoked') || msg.includes('revoked')) {
        return true;
    }
    if (status === 401 || msg.includes('invalid credentials') || msg.includes('unauthorized')) {
        return true;
    }
    return false;
};

const isTransientGmailError = (error) => {
    if (isRevokedOrUnauthorizedError(error)) {
        return false;
    }

    const status = extractHttpStatus(error);
    if (status === 429 || (status !== null && status >= 500 && status <= 599)) {
        return true;
    }

    const code = String(error?.code || '').toUpperCase();
    if (code === 'ETIMEDOUT' || code === 'ECONNRESET' || code === 'EAI_AGAIN' || code === 'ENOTFOUND') {
        return true;
    }

    const msg = String(error?.message || '').toLowerCase();
    return (
        msg.includes('rate limit') ||
        msg.includes('ratelimitexceeded') ||
        msg.includes('userratelimitexceeded') ||
        msg.includes('backend error') ||
        msg.includes('service unavailable') ||
        msg.includes('too many requests')
    );
};

const getRetryAfterMs = (error) => {
    const headerVal =
        error?.retryAfter ??
        error?.response?.headers?.['retry-after'] ??
        error?.response?.headers?.get?.('retry-after');
    if (headerVal === undefined || headerVal === null) {
        return null;
    }
    const seconds = Number(headerVal);
    if (Number.isFinite(seconds) && seconds > 0) {
        return seconds * 1000;
    }
    return null;
};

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
const buildSearchQuery = (keywords = SUBSCRIPTION_KEYWORDS, { daysBack = null } = {}) => {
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

    const invalidateToken = async (reason, { status = 401, code = 'GMAIL_TOKEN_REVOKED', cause = null } = {}) => {
        await GmailToken.deleteOne({ userId });
        throw new GmailFetchError(
            reason || 'Gmail authorization expired or was revoked. Please reconnect Gmail.',
            { status, code, reconnectRequired: true, cause }
        );
    };

    try {
        const refresh = reencryptIfNeeded(gmailToken.refreshToken);
        if (refresh.rotated) gmailToken.refreshToken = refresh.encryptedToken;
    } catch (error) {
        if (
            error?.message?.includes('Invalid encrypted token') ||
            error?.message?.includes('Unsupported state') ||
            error?.message?.includes('Failed to decrypt token')
        ) {
            return invalidateToken('Stored Gmail token is invalid. Please reconnect Gmail.', { cause: error });
        }
        throw error;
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
            newTokens = await withRetry(() => refreshAccessToken(gmailToken.refreshToken), retryOptions);
        } catch (error) {
            if (
                error?.message?.includes('Invalid encrypted token') ||
                error?.message?.includes('Unsupported state') ||
                error?.message?.includes('Failed to decrypt token') ||
                isRevokedOrUnauthorizedError(error)
            ) {
                return invalidateToken('Gmail authorization expired or was revoked. Please reconnect Gmail.', {
                    cause: error,
                });
            }
            throw error;
        }

        if (!newTokens?.access_token) {
            return invalidateToken('Gmail authorization expired or was revoked. Please reconnect Gmail.');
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
        if (
            error?.message?.includes('Invalid encrypted token') ||
            error?.message?.includes('Unsupported state') ||
            error?.message?.includes('Failed to decrypt token')
        ) {
            return invalidateToken('Stored Gmail token is invalid. Please reconnect Gmail.', { cause: error });
        }
        throw error;
    }

    return { accessToken, gmailToken };
};

const wrapExhaustedError = (error) => {
    if (error instanceof GmailFetchError) {
        return error;
    }
    const status = extractHttpStatus(error);
    if (status === 429 || String(error?.message || '').toLowerCase().includes('rate limit')) {
        const retryAfterMs = getRetryAfterMs(error);
        return new GmailFetchError('Gmail API rate limit exceeded. Please resume sync shortly.', {
            status: 429,
            code: 'GMAIL_RATE_LIMITED',
            retryAfter: retryAfterMs ? Math.ceil(retryAfterMs / 1000) : 60,
            cause: error,
        });
    }
    if (status !== null && status >= 500 && status <= 599) {
        return new GmailFetchError('Gmail service is temporarily unavailable. Please retry or resume sync.', {
            status: 503,
            code: 'GMAIL_UPSTREAM_UNAVAILABLE',
            cause: error,
        });
    }
    return error;
};

/**
 * Fetch subscription-related emails with optional daysBack window, cursor pagination,
 * and bounded exponential-backoff retry handling for 429 / 5xx errors.
 */
export const fetchTransactionalEmails = async (userId, options = {}) => {
    const {
        maxResults = DEFAULT_MAX_RESULTS,
        pageToken = null,
        keywords = SUBSCRIPTION_KEYWORDS,
        daysBack = null,
        retryOptions = {},
    } = options;

    const normalizedMaxResults = Math.min(
        Math.max(Number.parseInt(String(maxResults), 10) || DEFAULT_MAX_RESULTS, 1),
        MAX_PAGE_RESULTS
    );
    const normalizedDaysBack = normalizeDaysBack(daysBack);
    const query = buildSearchQuery(keywords, { daysBack: normalizedDaysBack });

    const performSearch = async (forceRefresh = false) => {
        const { accessToken } = await getValidAccessToken(userId, forceRefresh, retryOptions);
        const searchResult = await withRetry(
            () => searchEmails(accessToken, query, normalizedMaxResults, pageToken || null),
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
        if (error instanceof GmailFetchError) {
            throw error;
        }
        if (isRevokedOrUnauthorizedError(error)) {
            console.log('[Gmail] Unauthorized/expired access token, forcing token refresh and retrying...');
            try {
                const retryResult = await performSearch(true);
                accessToken = retryResult.accessToken;
                searchResult = retryResult.searchResult;
            } catch (retryError) {
                if (retryError instanceof GmailFetchError) {
                    throw retryError;
                }
                if (isRevokedOrUnauthorizedError(retryError)) {
                    await GmailToken.deleteOne({ userId });
                    throw new GmailFetchError(
                        'Gmail authorization expired or was revoked. Please reconnect Gmail.',
                        { status: 401, code: 'GMAIL_TOKEN_REVOKED', reconnectRequired: true, cause: retryError }
                    );
                }
                throw wrapExhaustedError(retryError);
            }
        } else {
            throw wrapExhaustedError(error);
        }
    }

    if (!searchResult?.messages || searchResult.messages.length === 0) {
        return {
            emails: [],
            nextPageToken: searchResult?.nextPageToken || null,
            totalEstimate: searchResult?.resultSizeEstimate || 0,
            daysBack: normalizedDaysBack,
            query,
            message: 'No subscription-related emails found',
        };
    }

    const emails = await Promise.all(
        searchResult.messages.map(async (msg) => {
            try {
                return await withRetry(() => getEmailMetadata(accessToken, msg.id), retryOptions);
            } catch {
                return null;
            }
        })
    );

    const validEmails = emails.filter((email) => email !== null);

    return {
        emails: validEmails,
        nextPageToken: searchResult.nextPageToken || null,
        totalEstimate: searchResult.resultSizeEstimate || 0,
        daysBack: normalizedDaysBack,
        query,
    };
};

export { SUBSCRIPTION_KEYWORDS, buildSearchQuery };
