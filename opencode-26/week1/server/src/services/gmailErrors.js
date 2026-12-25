/**
 * Gmail failures: what each one means, which ones are worth retrying,
 * and what the client is told.
 */

const ERRORS = {
    GMAIL_NOT_CONNECTED: [400, 'Gmail not connected. Please connect your Gmail first.'],
    GMAIL_RECONNECT_REQUIRED: [401, 'Gmail access has expired or was revoked. Please reconnect Gmail.'],
    GMAIL_RATE_LIMITED: [429, 'Gmail is limiting requests right now. Please try again shortly.'],
    GMAIL_UNAVAILABLE: [503, 'Gmail is not responding right now. Please try again shortly.'],
    INVALID_PAGE_TOKEN: [400, 'This scan can no longer be continued. Please start a new scan.'],
    INVALID_SYNC_OPTIONS: [400, 'Invalid sync options.'],
};

const DEFAULT_RATE_LIMIT_WAIT = 60; // seconds; Gmail quotas are counted per minute
const MAX_RETRIES = 3;

/** How long one page may keep starting new Gmail requests. */
export const PAGE_BUDGET_MS = 25_000;

export class GmailError extends Error {
    constructor(code, { message, retryAfter, cause } = {}) {
        const [status, defaultMessage] = ERRORS[code];
        super(message || defaultMessage, { cause });
        this.name = 'GmailError';
        this.code = code;
        this.status = status;
        this.retryAfter = retryAfter;
    }
}

export const statusOf = (error) => error?.response?.status;

const reasonOf = (error) => error?.response?.data?.error?.errors?.[0]?.reason;

// Google reports rate limits as 429, and also as 403 with one of these reasons.
const isRateLimit = (error) =>
    statusOf(error) === 429 ||
    (statusOf(error) === 403 && ['rateLimitExceeded', 'userRateLimitExceeded'].includes(reasonOf(error)));

// Waiting a few seconds does not help here, so it is reported but never retried.
const isDailyLimit = (error) => statusOf(error) === 403 && reasonOf(error) === 'dailyLimitExceeded';

// The request was sent (it has a config) but no response came back: a timeout or network failure.
const isNetworkFailure = (error) => Boolean(error?.config) && !error.response;

export const isTransient = (error) =>
    isRateLimit(error) || statusOf(error) >= 500 || isNetworkFailure(error);

/** The user has to go through Google's consent screen again; nothing else will fix it. */
export const needsReconnect = (error) =>
    error?.response?.data?.error === 'invalid_grant' ||
    (statusOf(error) === 403 && reasonOf(error) === 'insufficientPermissions');

// Retry-After is either a number of seconds or a date.
const retryAfterSeconds = (error) => {
    const header = error?.response?.headers?.['retry-after'];
    const seconds = Number(header) || (Date.parse(header) - Date.now()) / 1000;
    return seconds > 0 ? Math.ceil(seconds) : undefined;
};

/** Kept on an object so tests can record the waits instead of sitting through them. */
export const timer = {
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * Run a Gmail request, retrying temporary failures with exponential backoff:
 * 1, 2 and 4 seconds, plus up to a second of jitter, or longer if Google asks for it.
 * Gives up early when the wait would not fit before the deadline.
 */
export const withRetry = async (task, deadline = Date.now() + PAGE_BUDGET_MS) => {
    for (let attempt = 0; ; attempt += 1) {
        try {
            return await task();
        } catch (error) {
            if (!isTransient(error) || attempt === MAX_RETRIES) throw error;

            const backoff = 1000 * 2 ** attempt + Math.random() * 1000;
            const wait = Math.max(backoff, (retryAfterSeconds(error) || 0) * 1000);
            if (Date.now() + wait > deadline) throw error;
            await timer.sleep(wait);
        }
    }
};

/** Translate a failed Gmail request into something the client can act on. */
export const toGmailError = (error, { pageToken } = {}) => {
    if (error instanceof GmailError) return error;

    if (isRateLimit(error) || isDailyLimit(error)) {
        const retryAfter = retryAfterSeconds(error) || DEFAULT_RATE_LIMIT_WAIT;
        return new GmailError('GMAIL_RATE_LIMITED', { retryAfter, cause: error });
    }
    if (isTransient(error)) {
        return new GmailError('GMAIL_UNAVAILABLE', { retryAfter: retryAfterSeconds(error), cause: error });
    }
    // Everything else in the request is built here, so a rejected request with a cursor means the cursor is dead.
    if (pageToken && statusOf(error) === 400) {
        return new GmailError('INVALID_PAGE_TOKEN', { cause: error });
    }
    return error;
};
