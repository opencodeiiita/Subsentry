import { setTimeout as sleep } from 'node:timers/promises';

const MAX_ATTEMPTS = 4;
const BASE_DELAY_MS = 500;
const MAX_DELAY_MS = 8000;

const NETWORK_ERRORS = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE']);
const QUOTA_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded']);

export class GmailReconnectError extends Error {
    constructor() {
        super('Your Gmail access has expired or was revoked. Please reconnect Gmail.');
        this.name = 'GmailReconnectError';
    }
}

export const gmailStatus = (error) =>
    Number(error?.response?.status ?? error?.status ?? error?.code) || null;

// Gmail reports some quota errors as 403 instead of 429.
export const isRateLimited = (error) =>
    gmailStatus(error) === 429 ||
    (gmailStatus(error) === 403 && Boolean(error.errors?.some(({ reason }) => QUOTA_REASONS.has(reason))));

export const isTransient = (error) =>
    isRateLimited(error) || gmailStatus(error) >= 500 || NETWORK_ERRORS.has(error?.code);

export const isRevoked = (error) =>
    error?.response?.data?.error === 'invalid_grant' ||
    /invalid_grant|Invalid encrypted token|Unsupported state|Failed to decrypt token/.test(error?.message ?? '');

const retryAfterMs = (error) => {
    const headers = error?.response?.headers;
    const seconds = Number(headers?.get?.('retry-after') ?? headers?.['retry-after']);
    return seconds > 0 ? seconds * 1000 : 0;
};

export const withBackoff = async (request) => {
    for (let attempt = 1; ; attempt += 1) {
        try {
            return await request();
        } catch (error) {
            if (attempt === MAX_ATTEMPTS || !isTransient(error)) throw error;
            const backoff = BASE_DELAY_MS * 2 ** (attempt - 1) * (1 + Math.random() / 2);
            await sleep(Math.min(Math.max(backoff, retryAfterMs(error)), MAX_DELAY_MS));
        }
    }
};
