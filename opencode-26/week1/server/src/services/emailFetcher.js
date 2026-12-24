import { GmailToken } from '../models/GmailToken.js';
import { SubscriptionCandidate } from '../models/SubscriptionCandidate.js';
import {
    searchEmails,
    getEmailMetadata,
    refreshAccessToken,
    encryptToken,
    reencryptIfNeeded,
} from '../config/gmail.config.js';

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

export const SYNC_DAYS_BACK_OPTIONS = [30, 90, 180, 365];
export const DEFAULT_DAYS_BACK = 90;
export const MIN_DAYS_BACK = 1;
export const MAX_DAYS_BACK = 3650;
export const DEFAULT_MAX_RESULTS = 20;
export const MAX_MAX_RESULTS = 100;

export class GmailServiceError extends Error {
    constructor(message, {
        code = 'GMAIL_ERROR',
        status = 500,
        needsReconnect = false,
        action = null,
        retryAfter = null,
        cause = null,
    } = {}) {
        super(message);
        this.name = 'GmailServiceError';
        this.code = code;
        this.status = status;
        this.needsReconnect = needsReconnect;
        this.action = action;
        this.retryAfter = retryAfter;
        if (cause) this.cause = cause;
    }
}

/**
 * Build Gmail search query from keywords.
 * Optionally bounds the search window with Gmail's newer_than operator.
 */
const buildSearchQuery = (keywords = SUBSCRIPTION_KEYWORDS, daysBack = null) => {
    const terms = Array.isArray(keywords) && keywords.length > 0
        ? keywords
        : SUBSCRIPTION_KEYWORDS;
    const keywordQuery = terms.map((k) => `(${k})`).join(' OR ');
    if (daysBack === null || daysBack === undefined) {
        return keywordQuery;
    }
    return `(${keywordQuery}) newer_than:${daysBack}d`;
};

/**
 * Validate/normalize daysBack from API input.
 */
export const normalizeDaysBack = (value, fallback = DEFAULT_DAYS_BACK) => {
    if (value === undefined || value === null || value === '') {
        return fallback;
    }
    if (typeof value !== 'number' && typeof value !== 'string') {
        throw new GmailServiceError(
            `daysBack must be an integer between ${MIN_DAYS_BACK} and ${MAX_DAYS_BACK}.`,
            { code: 'INVALID_SYNC_OPTIONS', status: 400 }
        );
    }
    const parsed = typeof value === 'number' ? value : Number(value.trim());
    if (!Number.isInteger(parsed) || parsed < MIN_DAYS_BACK || parsed > MAX_DAYS_BACK) {
        throw new GmailServiceError(
            `daysBack must be an integer between ${MIN_DAYS_BACK} and ${MAX_DAYS_BACK}.`,
            { code: 'INVALID_SYNC_OPTIONS', status: 400 }
        );
    }
    return parsed;
};

/**
 * Validate/normalize maxResults from API input, capped at Gmail's page size.
 */
export const normalizeMaxResults = (value, fallback = DEFAULT_MAX_RESULTS) => {
    if (value === undefined || value === null || value === '') {
        return fallback;
    }
    if (typeof value !== 'number' && typeof value !== 'string') {
        throw new GmailServiceError(
            `maxResults must be an integer between 1 and ${MAX_MAX_RESULTS}.`,
            { code: 'INVALID_SYNC_OPTIONS', status: 400 }
        );
    }
    const parsed = typeof value === 'number' ? value : Number(value.trim());
    if (!Number.isInteger(parsed) || parsed < 1) {
        throw new GmailServiceError(
            `maxResults must be an integer between 1 and ${MAX_MAX_RESULTS}.`,
            { code: 'INVALID_SYNC_OPTIONS', status: 400 }
        );
    }
    return Math.min(parsed, MAX_MAX_RESULTS);
};

/**
 * Validate/normalize an opaque Gmail page token.
 */
export const normalizePageToken = (value) => {
    if (value === undefined || value === null || value === '') {
        return null;
    }
    if (typeof value !== 'string') {
        throw new GmailServiceError('pageToken must be a string.', {
            code: 'INVALID_SYNC_OPTIONS',
            status: 400,
        });
    }
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const readHeader = (error, name) => {
    const headers = error?.response?.headers;
    if (!headers) return undefined;
    if (typeof headers.get === 'function') {
        return headers.get(name) ?? headers.get(name.toLowerCase()) ?? undefined;
    }
    return headers[name] ?? headers[name.toLowerCase()] ?? headers[name.toUpperCase()];
};

export const getGmailErrorStatus = (error) => {
    const values = [
        error?.status,
        error?.statusCode,
        error?.code,
        error?.response?.status,
        error?.response?.statusCode,
        error?.response?.data?.error?.code,
        error?.cause?.status,
        error?.cause?.code,
    ];
    for (const value of values) {
        if (typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599) {
            return value;
        }
        if (typeof value === 'string' && /^[45]\d\d$/.test(value.trim())) {
            return Number(value.trim());
        }
    }
    return null;
};

const getErrorMessage = (error) => {
    const nestedError = error?.response?.data?.error;
    const nestedMessage = typeof nestedError === 'string' ? nestedError : nestedError?.message;
    const nestedReasons = Array.isArray(error?.errors)
        ? error.errors.map((entry) => `${entry?.reason ?? ''} ${entry?.message ?? ''}`).join(' ')
        : '';
    return [
        error?.message,
        nestedMessage,
        nestedReasons,
    ].filter(Boolean).join(' ');
};

export const isTransientGmailError = (error) => {
    const status = getGmailErrorStatus(error);
    if (status === 429 || (status !== null && status >= 500 && status <= 599)) {
        return true;
    }
    const message = getErrorMessage(error);
    return /\b429\b|\b5\d\d\b|rate limit|rateLimitExceeded|userRateLimitExceeded|quota exceeded|backend error|service unavailable|internal server error|ECONNRESET|ETIMEDOUT|EAI_AGAIN/i.test(message);
};

export const isRevokedTokenError = (error) => {
    if (!error) return false;
    if (error.code === 'GMAIL_REAUTH_REQUIRED' || error.revoked === true) {
        return true;
    }
    if (error.code === 'GMAIL_NOT_CONNECTED') {
        return false;
    }
    const status = getGmailErrorStatus(error);
    if (status === 401) {
        return true;
    }
    const message = getErrorMessage(error).toLowerCase();
    return /invalid credentials|invalid_grant|token has been expired or revoked|revoked|unauthorized_client|invalid_token/.test(message);
};

const getRetryAfterMs = (error) => {
    const rawHeader = readHeader(error, 'retry-after');
    const raw = rawHeader ?? error?.retryAfter;
    if (raw === undefined || raw === null || raw === '') return null;
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && numeric >= 0) {
        // Retry-After headers and our API contract are expressed in seconds.
        return numeric * 1000;
    }
    const dateMs = Date.parse(String(raw));
    if (Number.isFinite(dateMs)) {
        return Math.max(0, dateMs - Date.now());
    }
    return null;
};

const envNonNegativeInt = (name, fallback) => {
    const parsed = Number.parseInt(process.env[name], 10);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
};

const resolveRetrySettings = (overrides = {}) => ({
    maxRetries: Math.min(10, Math.max(0, Number.isInteger(overrides.maxRetries)
        ? overrides.maxRetries
        : envNonNegativeInt('GMAIL_RETRY_MAX_RETRIES', 3))),
    baseDelayMs: Math.min(30_000, Math.max(0, Number.isFinite(overrides.baseDelayMs)
        ? overrides.baseDelayMs
        : envNonNegativeInt('GMAIL_RETRY_BASE_MS', 250))),
    maxDelayMs: Math.min(30_000, Math.max(0, Number.isFinite(overrides.maxDelayMs)
        ? overrides.maxDelayMs
        : envNonNegativeInt('GMAIL_RETRY_MAX_DELAY_MS', 4000))),
    sleep: typeof overrides.sleep === 'function' ? overrides.sleep : sleep,
});

/**
 * Retry transient Gmail API errors (429/5xx) with bounded exponential backoff.
 */
export const withGmailRetry = async (operation, options = {}) => {
    const { maxRetries, baseDelayMs, maxDelayMs, sleep: sleepFn } = resolveRetrySettings(options);
    let attempt = 0;
    let lastError;

    while (attempt <= maxRetries) {
        try {
            return await operation(attempt);
        } catch (error) {
            lastError = error;
            if (!isTransientGmailError(error) || attempt >= maxRetries) {
                throw error;
            }

            const exponentialDelay = Math.min(maxDelayMs, baseDelayMs * (2 ** attempt));
            const retryAfterMs = getRetryAfterMs(error);
            const delay = retryAfterMs === null
                ? exponentialDelay
                : Math.min(maxDelayMs, Math.max(exponentialDelay, retryAfterMs));
            await sleepFn(delay);
            attempt += 1;
        }
    }

    throw lastError;
};

const createReconnectError = (cause = null) => new GmailServiceError(
    'Gmail access was revoked or expired. Please reconnect Gmail to continue syncing.',
    {
        code: 'GMAIL_REAUTH_REQUIRED',
        status: 401,
        needsReconnect: true,
        action: 'reconnect',
        cause,
    }
);

const createNotConnectedError = () => new GmailServiceError(
    'Gmail not connected',
    {
        code: 'GMAIL_NOT_CONNECTED',
        status: 400,
        needsReconnect: true,
        action: 'connect',
    }
);

/**
 * Persist that a mailbox's OAuth grant is no longer usable.
 */
export const markGmailConnectionRevoked = async (userId, reason) => {
    const update = {
        status: 'REVOKED',
        revokedAt: new Date(),
        lastError: reason || 'Gmail access was revoked. Please reconnect Gmail.',
    };
    try {
        if (typeof GmailToken?.updateOne === 'function') {
            await GmailToken.updateOne({ userId }, { $set: update });
        } else if (typeof GmailToken?.findOneAndUpdate === 'function') {
            await GmailToken.findOneAndUpdate({ userId }, { $set: update });
        }
    } catch (error) {
        // Never mask the original auth failure if persistence fails.
        console.error('[Gmail] Failed to mark connection revoked:', error?.message);
    }
    return update;
};

/**
 * Get valid access token for user, refreshing if needed
 * @param {string} userId - User ID
 * @param {boolean} forceRefresh - Force token refresh
 * @param {Object} retryOptions - Retry settings for transient refresh failures
 * @returns {Object} - { accessToken, gmailToken }
 */
const getValidAccessToken = async (userId, forceRefresh = false, retryOptions = {}) => {
    const gmailToken = await GmailToken.findOne({ userId });

    if (!gmailToken) {
        throw createNotConnectedError();
    }

    if (gmailToken.status === 'REVOKED') {
        throw createReconnectError();
    }

    const invalidateToken = async (reason) => {
        await markGmailConnectionRevoked(userId, reason);
        throw createReconnectError();
    };

    // Save both tokens together after refreshing or reading the access token.
    try {
        const refresh = reencryptIfNeeded(gmailToken.refreshToken);
        if (refresh.rotated) gmailToken.refreshToken = refresh.encryptedToken;
    } catch (error) {
        if (error?.message?.includes('Invalid encrypted token') || error?.message?.includes('Unsupported state')) {
            return invalidateToken('Stored Gmail token is invalid. Please reconnect Gmail.');
        }
        throw error;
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
            newTokens = await withGmailRetry(
                () => refreshAccessToken(gmailToken.refreshToken),
                retryOptions
            );
        } catch (error) {
            if (
                isRevokedTokenError(error) ||
                error?.message?.includes('Invalid encrypted token') ||
                error?.message?.includes('Unsupported state')
            ) {
                return invalidateToken('Stored Gmail token is invalid or was revoked. Please reconnect Gmail.');
            }
            throw error;
        }

        if (!newTokens?.access_token) {
            return invalidateToken('Gmail token refresh did not return an access token. Please reconnect Gmail.');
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
        if (typeof gmailToken.isModified !== 'function' || gmailToken.isModified()) {
            await gmailToken.save();
        }
    } catch (error) {
        if (
            error?.message?.includes('Invalid encrypted token') ||
            error?.message?.includes('Unsupported state') ||
            error?.message?.includes('Failed to decrypt token')
        ) {
            return invalidateToken('Stored Gmail token is invalid. Please reconnect Gmail.');
        }
        throw error;
    }
    return { accessToken, gmailToken };
};

const findProcessedMessageIds = async (userId, messageIds) => {
    if (messageIds.length === 0) return new Set();
    if (typeof SubscriptionCandidate?.find !== 'function') return new Set();
    // Avoid buffering an offline Mongoose query in isolated unit tests.
    if (SubscriptionCandidate.db && SubscriptionCandidate.db.readyState !== 1) {
        return new Set();
    }

    try {
        const query = SubscriptionCandidate.find({
            userId,
            messageId: { $in: messageIds },
        });
        let rows;
        if (query && typeof query.select === 'function') {
            const selected = query.select('messageId');
            rows = typeof selected?.lean === 'function' ? await selected.lean() : await selected;
        } else {
            rows = await query;
        }
        return new Set((Array.isArray(rows) ? rows : [])
            .map((row) => row?.messageId)
            .filter(Boolean));
    } catch (error) {
        console.error('[Gmail] Failed to load processed message IDs:', error?.message);
        return new Set();
    }
};

/**
 * Fetch subscription-related emails
 * @param {string} userId - User ID
 * @param {Object} options - Fetch options
 * @param {number} options.daysBack - Restrict scan to last N days (default 90)
 * @param {number} options.maxResults - Max emails to return (default 20, capped at 100)
 * @param {string} options.pageToken - Pagination cursor
 * @param {string[]} options.keywords - Custom keywords (optional)
 * @param {boolean} options.skipProcessed - Skip messageIds already stored as candidates (default true)
 * @param {Object} options.retry - Retry overrides { maxRetries, baseDelayMs, maxDelayMs, sleep }
 */
export const fetchTransactionalEmails = async (userId, options = {}) => {
    const {
        maxResults: rawMaxResults = DEFAULT_MAX_RESULTS,
        pageToken: rawPageToken = null,
        keywords = SUBSCRIPTION_KEYWORDS,
        daysBack: rawDaysBack = DEFAULT_DAYS_BACK,
        skipProcessed = true,
        retry = {},
    } = options;

    const daysBack = normalizeDaysBack(rawDaysBack);
    const maxResults = normalizeMaxResults(rawMaxResults);
    const pageToken = normalizePageToken(rawPageToken);
    const query = buildSearchQuery(keywords, daysBack);

    // Helper function to perform the search
    const performSearch = async (forceRefresh = false) => {
        const { accessToken } = await getValidAccessToken(userId, forceRefresh, retry);
        const searchResult = await withGmailRetry(
            () => searchEmails(accessToken, query, maxResults, pageToken),
            retry
        );
        return { accessToken, searchResult };
    };

    let accessToken;
    let searchResult;

    try {
        // First attempt
        const result = await performSearch(false);
        accessToken = result.accessToken;
        searchResult = result.searchResult;
    } catch (error) {
        if (error?.code === 'GMAIL_REAUTH_REQUIRED' || error?.code === 'GMAIL_NOT_CONNECTED') {
            throw error;
        }
        // If Invalid Credentials (401), force refresh and retry once.
        if (isRevokedTokenError(error)) {
            console.log('[Gmail] Invalid credentials, forcing token refresh and retrying...');
            try {
                const result = await performSearch(true);
                accessToken = result.accessToken;
                searchResult = result.searchResult;
            } catch (retryError) {
                if (isRevokedTokenError(retryError)) {
                    if (retryError?.code !== 'GMAIL_REAUTH_REQUIRED') {
                        await markGmailConnectionRevoked(userId, retryError.message);
                    }
                    throw createReconnectError(retryError);
                }
                throw retryError;
            }
        } else {
            throw error;
        }
    }

    const messages = Array.isArray(searchResult?.messages) ? searchResult.messages : [];
    const scannedCount = messages.length;
    const nextPageToken = searchResult?.nextPageToken || null;
    const totalEstimate = searchResult?.resultSizeEstimate || 0;

    let messagesToFetch = messages;
    let skippedDuplicatesCount = 0;

    if (skipProcessed && messages.length > 0) {
        const messageIds = [...new Set(
            messages
                .map((msg) => msg?.id)
                .filter((id) => typeof id === 'string' && id.trim())
        )];
        const processedIds = await findProcessedMessageIds(userId, messageIds);
        const seenInPage = new Set();
        messagesToFetch = messages.filter((msg) => {
            const id = msg?.id;
            if (typeof id !== 'string' || !id.trim()) return false;
            if (processedIds.has(id) || seenInPage.has(id)) {
                skippedDuplicatesCount += 1;
                return false;
            }
            seenInPage.add(id);
            return true;
        });
    }

    if (messagesToFetch.length === 0) {
        return {
            emails: [],
            nextPageToken,
            totalEstimate,
            scannedCount,
            newCandidatesCount: 0,
            skippedDuplicatesCount,
            daysBack,
            maxResults,
            message: scannedCount === 0
                ? 'No subscription-related emails found'
                : 'No new subscription-related emails found',
        };
    }

    // Fetch metadata for each email; retry transient Gmail API failures.
    let emails;
    try {
        emails = await Promise.all(
            messagesToFetch.map(async (msg) => {
                try {
                    return await withGmailRetry(
                        () => getEmailMetadata(accessToken, msg.id),
                        retry
                    );
                } catch (error) {
                    if (isRevokedTokenError(error)) {
                        throw error;
                    }
                    // Skip non-auth emails that fail to fetch
                    return null;
                }
            })
        );
    } catch (error) {
        if (isRevokedTokenError(error)) {
            if (error?.code !== 'GMAIL_REAUTH_REQUIRED') {
                await markGmailConnectionRevoked(userId, error.message);
            }
            throw createReconnectError(error);
        }
        throw error;
    }

    // Filter out failed fetches
    const validEmails = emails.filter(email => email !== null);

    return {
        emails: validEmails,
        nextPageToken,
        totalEstimate,
        scannedCount,
        newCandidatesCount: 0,
        skippedDuplicatesCount,
        daysBack,
        maxResults,
    };
};

export { SUBSCRIPTION_KEYWORDS, buildSearchQuery };
