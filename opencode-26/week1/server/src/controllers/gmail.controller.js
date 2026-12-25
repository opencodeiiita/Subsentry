import { GmailToken } from '../models/GmailToken.js';
import { IgnoredEmail } from '../models/IgnoredEmail.js';
import { OAuthState, OAUTH_STATE_TTL_MS } from '../models/OAuthState.js';
import {
    generateAuthUrl,
    exchangeCodeForTokens,
    getUserEmail,
    encryptToken,
    generateState,
} from '../config/gmail.config.js';
import { SubscriptionCandidate } from '../models/SubscriptionCandidate.js';
import { fetchTransactionalEmails, markNeedsReconnect } from '../services/emailFetcher.js';
import {
    GmailReconnectError, gmailStatus, isRateLimited, isRevoked, isTransient,
} from '../services/gmailRetry.js';
import { parseEmails as parseEmailsService, parseAndGroupByService } from '../services/emailParser.js';
import {
    approveCandidate, CandidateReviewError, listCandidates, rejectCandidate,
    looksLikeSubscription, saveCandidates,
} from '../services/subscriptionSaver.js';

const DEFAULT_CLIENT_URL = 'http://localhost:3000';
const SYNC_RANGES = [30, 90, 180, 365];
const DEFAULT_SYNC_DAYS = 90;

/**
 * Resolves a validated HTTP/HTTPS origin for client redirects, preventing
 * open-redirect or path injection via incoming query parameters.
 */
function resolveSafeClientOrigin(req) {
    const rawCandidate =
        req?.app?.locals?.clientUrl ||
        (process.env.CLIENT_URL || '')
            .split(',')
            .map((entry) => entry.trim().replace(/\/+$/, ''))
            .find(Boolean) ||
        DEFAULT_CLIENT_URL;

    try {
        const parsed = new URL(rawCandidate);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            return parsed.origin;
        }
    } catch {
        // Fall through to safe local default
    }

    return DEFAULT_CLIENT_URL;
}

function buildSettingsRedirectUrl(req, params) {
    const redirectUrl = new URL('/settings', resolveSafeClientOrigin(req));
    redirectUrl.search = new URLSearchParams(params).toString();
    return redirectUrl.toString();
}

function sendGmailError(res, error, fallback) {
    if (error.message === 'Gmail not connected') {
        return res.status(400).json({
            success: false,
            error: 'Gmail not connected. Please connect your Gmail first.',
        });
    }
    if (error instanceof GmailReconnectError) {
        return res.status(401).json({ success: false, error: error.message, needsReconnect: true });
    }
    if (isRateLimited(error)) {
        return res.status(429).json({
            success: false,
            error: 'Rate limit exceeded. Please try again later.',
            retryAfter: 60,
        });
    }
    if (isTransient(error)) {
        return res.status(503).json({
            success: false,
            error: 'Gmail is not responding right now. Please try again shortly.',
        });
    }
    return res.status(500).json({ success: false, error: fallback });
}

function parseForReview(emails) {
    const parsed = parseEmailsService(emails);
    // The current parser guesses the renewal from the message date or today's date.
    for (const email of parsed) {
        if (email.extractedData) email.extractedData.renewalDate = null;
    }
    return parsed;
}

/**
 * Initiate Gmail OAuth flow
 * GET /api/gmail/auth
 */
export const initiateAuth = async (req, res) => {
    try {
        if (!req.user?.id) {
            return res.status(401).json({
                success: false,
                error: 'Authentication required',
            });
        }

        if (!resolveSafeClientOrigin(req)) {
            return res.status(503).json({ success: false, error: 'Gmail sign-in unavailable' });
        }

        // Persist single-use CSRF state token in MongoDB with a 10-minute TTL
        const state = generateState();
        const expiresAt = new Date(Date.now() + OAUTH_STATE_TTL_MS);

        await OAuthState.create({
            state,
            userId: req.user.id,
            expiresAt,
        });

        const authUrl = generateAuthUrl(state);

        res.json({
            success: true,
            authUrl,
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            error: 'Failed to initiate OAuth flow',
        });
    }
};

/**
 * Handle OAuth callback from Google
 * GET /api/gmail/callback
 */
export const handleCallback = async (req, res) => {
    if (!resolveSafeClientOrigin(req)) {
        return res.status(503).json({ success: false, error: 'Gmail sign-in unavailable' });
    }

    try {
        const { code, state, error } = req.query;

        console.log('[Gmail OAuth] Callback received:', { code: !!code, state: !!state, error });

        // Handle user denial
        if (error === 'access_denied') {
            return res.redirect(
                buildSettingsRedirectUrl(req, { gmail: 'denied' })
            );
        }

        // Reject missing, blank, or non-string (e.g. NoSQL operator) state tokens
        if (typeof state !== 'string' || !state.trim()) {
            console.log('[Gmail OAuth] Missing or invalid state param');
            return res.redirect(
                buildSettingsRedirectUrl(req, {
                    gmail: 'error',
                    message: 'invalid_state',
                })
            );
        }

        if (typeof code !== 'string' || !code.trim()) {
            console.log('[Gmail OAuth] Missing authorization code');
            return res.redirect(
                buildSettingsRedirectUrl(req, {
                    gmail: 'error',
                    message: 'missing_params',
                })
            );
        }

        // Atomically consume single-use state token only when unexpired
        const stateDoc = await OAuthState.findOneAndDelete({
            state: state.trim(),
            expiresAt: { $gt: new Date() },
        });
        console.log('[Gmail OAuth] State validation:', { stateValid: !!stateDoc });

        if (!stateDoc) {
            return res.redirect(
                buildSettingsRedirectUrl(req, {
                    gmail: 'error',
                    message: 'invalid_state',
                })
            );
        }

        const { userId } = stateDoc;

        console.log('[Gmail OAuth] Exchanging code for tokens...');
        // Exchange code for tokens
        const tokens = await exchangeCodeForTokens(code);
        console.log('[Gmail OAuth] Tokens received:', {
            hasAccessToken: !!tokens.access_token,
            hasRefreshToken: !!tokens.refresh_token
        });

        if (!tokens.access_token || !tokens.refresh_token) {
            return res.redirect(
                buildSettingsRedirectUrl(req, {
                    gmail: 'error',
                    message: 'token_exchange_failed',
                })
            );
        }

        // Get user email
        console.log('[Gmail OAuth] Getting user email...');
        const email = await getUserEmail(tokens.access_token);

        // Calculate expiry time
        // expiry_date is already a timestamp, not duration
        const expiresAt = new Date(tokens.expiry_date || Date.now() + 3600 * 1000);

        // Encrypt tokens before storage
        const encryptedAccessToken = encryptToken(tokens.access_token);
        const encryptedRefreshToken = encryptToken(tokens.refresh_token);

        // Store or update tokens
        console.log('[Gmail OAuth] Saving to database...');
        await GmailToken.findOneAndUpdate(
            { userId },
            {
                userId,
                email,
                accessToken: encryptedAccessToken,
                refreshToken: encryptedRefreshToken,
                expiresAt,
                needsReconnect: false,
                connectedAt: new Date(),
            },
            { upsert: true, new: true }
        );

        console.log('[Gmail OAuth] Success! Redirecting...');
        res.redirect(
            buildSettingsRedirectUrl(req, { gmail: 'success' })
        );
    } catch (error) {
        console.error('[Gmail OAuth] ERROR:', error.message);
        console.error('[Gmail OAuth] Stack:', error.stack);
        res.redirect(
            buildSettingsRedirectUrl(req, {
                gmail: 'error',
                message: 'callback_failed',
            })
        );
    }
};

/**
 * Get Gmail connection status
 * GET /api/gmail/status
 */
export const getStatus = async (req, res) => {
    try {
        if (!req.user?.id) {
            return res.status(401).json({
                success: false,
                error: 'Authentication required',
            });
        }

        const gmailToken = await GmailToken.findOne({ userId: req.user.id }).lean();

        if (!gmailToken) {
            return res.json({
                success: true,
                connected: false,
            });
        }

        const reconnectStatus = {
            success: true,
            connected: false,
            needsReconnect: true,
            email: gmailToken.email,
        };
        if (gmailToken.needsReconnect) return res.json(reconnectStatus);

        // Check if token is expired and try to refresh
        const isExpired = new Date() > new Date(gmailToken.expiresAt);

        if (isExpired) {
            try {
                const newTokens = await refreshAccessToken(gmailToken.refreshToken);

                // Update stored tokens
                gmailToken.accessToken = encryptToken(newTokens.access_token);
                gmailToken.expiresAt = new Date(newTokens.expiry_date || Date.now() + 3600 * 1000);
                await gmailToken.save();
            } catch (refreshError) {
                // Google being briefly unavailable is not a reason to drop the connection.
                if (isRevoked(refreshError)) {
                    await markNeedsReconnect(gmailToken);
                    return res.json(reconnectStatus);
                }
                console.error('[Gmail Status] Token refresh failed:', refreshError.message);
            }
            // Gmail can't be reached right now. That says nothing about the connection, so keep it.
        }

        res.json({
            success: true,
            connected: true,
            email: gmailToken.email,
            connectedAt: gmailToken.connectedAt,
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            error: 'Failed to get Gmail status',
        });
    }
};

/**
 * Disconnect Gmail account
 * POST /api/gmail/disconnect
 */
export const disconnect = async (req, res) => {
    try {
        if (!req.user?.id) {
            return res.status(401).json({
                success: false,
                error: 'Authentication required',
            });
        }

        const result = await GmailToken.deleteOne({ userId: req.user.id });
        await IgnoredEmail.deleteMany({ userId: req.user.id });

        if (result.deletedCount === 0) {
            return res.status(404).json({
                success: false,
                error: 'No Gmail connection found',
            });
        }

        res.json({
            success: true,
            message: 'Gmail disconnected successfully',
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            error: 'Failed to disconnect Gmail',
        });
    }
};

const handleGmailApiError = (res, error, fallbackMessage) => {
    if (error instanceof GmailFetchError) {
        const payload = {
            success: false,
            code: error.code,
            error: error.message,
        };
        if (error.reconnectRequired) {
            payload.reconnectRequired = true;
        }
        if (error.retryAfter) {
            payload.retryAfter = error.retryAfter;
        }
        return res.status(error.status).json(payload);
    }

    if (error.message === 'Gmail not connected') {
        return res.status(400).json({
            success: false,
            code: 'GMAIL_NOT_CONNECTED',
            reconnectRequired: true,
            error: 'Gmail not connected. Please connect your Gmail first.',
        });
    }

    if (error.code === 429 || error.status === 429 || error.message?.includes('Rate Limit')) {
        return res.status(429).json({
            success: false,
            code: 'GMAIL_RATE_LIMITED',
            error: 'Rate limit exceeded. Please try again later.',
            retryAfter: 60,
        });
    }

    return res.status(500).json({
        success: false,
        error: fallbackMessage,
    });
};
/**
 * Fetch transactional emails
 * GET /api/gmail/emails
 */
export const fetchEmails = async (req, res) => {
    try {
        if (!req.user?.id) {
            return res.status(401).json({
                success: false,
                error: 'Authentication required',
            });
        }

        // Parse query parameters
        const maxResults = Math.min(parseInt(req.query.maxResults || req.query.limit, 10) || 20, 100);
        const pageToken = req.query.pageToken || null;
        const daysBack = req.query.daysBack;
        const keywords = req.query.keywords
            ? req.query.keywords.split(',').map(k => k.trim())
            : undefined;

        const { emails, nextPageToken, totalEstimate } = await fetchTransactionalEmails(req.user.id, {
            maxResults,
            pageToken,
            daysBack,
            keywords,
        });

        res.json({
            success: true,
            emails,
            nextPageToken,
            totalEstimate,
            ...(emails.length === 0 && { message: 'No subscription-related emails found' }),
        });
    } catch (error) {
        sendGmailError(res, error, 'Failed to fetch emails');
    }
};

function readSyncOptions({ daysBack = DEFAULT_SYNC_DAYS, maxResults = 50, pageToken = null }) {
    const days = Number(daysBack);
    const limit = Number(maxResults);
    if (!SYNC_RANGES.includes(days)) {
        return { error: `daysBack must be one of: ${SYNC_RANGES.join(', ')}` };
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        return { error: 'maxResults must be a whole number from 1 to 100' };
    }
    if (pageToken !== null && typeof pageToken !== 'string') {
        return { error: 'pageToken must be a string' };
    }
    return { daysBack: days, maxResults: limit, pageToken: pageToken || null };
}

/**
 * Scan one page of a date range and stage new candidates
 * GET|POST /api/gmail/sync
 */
export const syncEmails = async (req, res) => {
    if (!req.user?.id) {
        return res.status(401).json({ success: false, error: 'Authentication required' });
    }

    const { error: invalid, ...options } = readSyncOptions({ ...req.query, ...req.body });
    if (invalid) return res.status(400).json({ success: false, error: invalid });

    const userId = req.user.id;
    try {
        const page = await fetchTransactionalEmails(userId, {
            ...options,
            findProcessedIds: (ids) =>
                SubscriptionCandidate.distinct('messageId', { userId, messageId: { $in: ids } }),
        });
        const parsed = parseForReview(page.emails);
        const result = await saveCandidates(parsed.filter((email) => email.vendorName), userId);

        return res.json({
            success: true,
            daysBack: options.daysBack,
            nextPageToken: page.nextPageToken,
            scannedCount: page.scannedCount,
            newCandidatesCount: result.saved,
            skippedDuplicatesCount: page.processedCount + result.skipped,
            failedCount: page.failedCount + result.errors,
        });
    } catch (error) {
        console.error('[Gmail Sync] ERROR:', error.message);
        if (options.pageToken && gmailStatus(error) === 400) {
            return res.status(400).json({
                success: false,
                error: 'This scan can no longer be continued. Please start it again.',
                restartRequired: true,
            });
        }
        return sendGmailError(res, error, 'Failed to sync Gmail');
    }
};

/**
 * Parse fetched emails for subscription data
 * POST /api/gmail/parse
 */
export const parseEmailsEndpoint = async (req, res) => {
    try {
        if (!req.user?.id) {
            return res.status(401).json({
                success: false,
                error: 'Authentication required',
            });
        }

        // Option 1: Parse provided emails from request body
        if (req.body.emails && Array.isArray(req.body.emails)) {
            const parsed = parseEmailsService(req.body.emails);
            const grouped = req.body.groupByService ? parseAndGroupByService(req.body.emails) : null;

            return res.json({
                success: true,
                parsed,
                grouped,
                count: parsed.length,
            });
        }

        // Option 2: Fetch and parse emails
        const maxResults = Math.min(parseInt(req.query.limit) || 20, 100);
        const pageToken = req.query.pageToken || null;

        // Fetch emails first
        const fetchResult = await fetchTransactionalEmails(req.user.id, {
            maxResults,
            pageToken,
        });

        if (!fetchResult.emails || fetchResult.emails.length === 0) {
            return res.json({
                success: true,
                parsed: [],
                message: 'No emails to parse',
            });
        }

        // Parse fetched emails
        const parsed = parseEmailsService(fetchResult.emails);
        const grouped = parseAndGroupByService(fetchResult.emails);

        res.json({
            success: true,
            parsed,
            grouped,
            count: parsed.length,
            nextPageToken: fetchResult.nextPageToken,
        });
    } catch (error) {
        console.error('[Parse Emails] ERROR:', error.message);
        console.error('[Parse Emails] Stack:', error.stack);

        sendGmailError(res, error, 'Failed to parse emails');
    }
};

/**
 * Stage selected messages for review without activating subscriptions
 * POST /api/gmail/save
 */
export const saveSubscriptions = async (req, res) => {
    try {
        if (!req.user?.id) {
            return res.status(401).json({
                success: false,
                error: 'Authentication required',
            });
        }

        const selectedIds = Array.isArray(req.body?.messageIds)
            ? req.body.messageIds.filter((id) => typeof id === 'string' && id.trim())
            : Array.isArray(req.body?.selectedMessageIds)
              ? req.body.selectedMessageIds.filter((id) => typeof id === 'string' && id.trim())
              : null;
        const selectedSet = selectedIds && selectedIds.length > 0 ? new Set(selectedIds) : null;

        let parsedEmails = req.body?.parsedEmails;
        const filterSelected = (emails) =>
            selectedSet ? emails.filter((email) => selectedSet.has(email.messageId)) : emails;

        let parsed;
        if (Array.isArray(parsedEmails) && parsedEmails.length > 0) {
            parsed = filterSelected(parsedEmails);
        } else {
            const maxResults = Math.min(parseInt(req.query.limit) || 50, 100);
            const { emails } = await fetchTransactionalEmails(req.user.id, { maxResults });
            if (!emails || emails.length === 0) {
                return res.json({
                    success: true,
                    saved: 0,
                    skipped: 0,
                    message: 'No emails to process',
                });
            }
            parsed = parseForReview(filterSelected(emails));
        }
        const result = await saveCandidates(parsed, req.user.id);

        res.json({
            success: true,
            ...result,
        });
    } catch (error) {
        sendGmailError(res, error, 'Failed to stage Gmail candidates');
    }
};

        sendGmailError(res, error, 'Failed to stage Gmail candidates');
    }
};

const reviewHandler = (action) => async (req, res) => {
    if (!req.user?.id) {
        return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    try {
        const result = await action(req, req.user.id);
        return res.json({ success: true, ...result });
    } catch (error) {
        if (error instanceof CandidateReviewError) {
            return res.status(error.status).json({
                success: false, error: error.message, ...error.details,
            });
        }
        return res.status(500).json({ success: false, error: 'Candidate review failed.' });
    }
};

export const getCandidates = reviewHandler(async (req, userId) => ({
    candidates: await listCandidates(userId, req.query.status ?? 'PENDING'),
}));

export const approve = reviewHandler(async (req, userId) => {
    if (req.body && (typeof req.body !== 'object' || Array.isArray(req.body))) {
        throw new CandidateReviewError(400, 'Invalid approval details.');
    }
    return { candidate: await approveCandidate(userId, req.params.id, req.body || {}) };
});

export const reject = reviewHandler(async (req, userId) => ({
    candidate: await rejectCandidate(userId, req.params.id),
}));

export const batchApprove = reviewHandler(async (req, userId) => {
    const ids = req.body?.candidateIds;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100 ||
        ids.some((id) => typeof id !== 'string')) {
        throw new CandidateReviewError(400, 'Provide between 1 and 100 candidate IDs.');
    }
    const results = [];
    for (const id of [...new Set(ids)]) {
        try {
            results.push({ id, candidate: await approveCandidate(userId, id) });
        } catch (error) {
            if (!(error instanceof CandidateReviewError)) throw error;
            results.push({ id, error: error.message, ...error.details });
        }
    }
    return { results };
});
