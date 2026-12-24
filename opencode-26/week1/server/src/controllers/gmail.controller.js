import { GmailToken } from '../models/GmailToken.js';
import { OAuthState, OAUTH_STATE_TTL_MS } from '../models/OAuthState.js';
import {
    generateAuthUrl,
    exchangeCodeForTokens,
    getUserEmail,
    refreshAccessToken,
    encryptToken,
    decryptToken,
    generateState,
} from '../config/gmail.config.js';
import {
    fetchTransactionalEmails,
    normalizeDaysBack,
    normalizeMaxResults,
    normalizePageToken,
    isRevokedTokenError,
    getGmailErrorStatus,
    markGmailConnectionRevoked,
} from '../services/emailFetcher.js';
import { parseEmails as parseEmailsService, parseAndGroupByService } from '../services/emailParser.js';
import {
    approveCandidate, CandidateReviewError, listCandidates, rejectCandidate,
    saveEmailSubscriptions, saveCandidates,
} from '../services/subscriptionSaver.js';

const DEFAULT_CLIENT_URL = 'http://localhost:3000';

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

function parseSyncOptions(req) {
    const query = req.query && typeof req.query === 'object' ? req.query : {};
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? req.body
        : {};
    const params = req.method === 'POST' ? { ...query, ...body } : query;

    return {
        daysBack: normalizeDaysBack(params.daysBack),
        maxResults: normalizeMaxResults(params.maxResults ?? params.limit),
        pageToken: normalizePageToken(params.pageToken),
        keywords: typeof params.keywords === 'string' && params.keywords.trim()
            ? params.keywords.split(',').map((keyword) => keyword.trim()).filter(Boolean)
            : undefined,
    };
}

function buildReconnectPayload(error) {
    const message = error?.message || 'Gmail access was revoked or expired. Please reconnect Gmail to continue syncing.';
    return {
        success: false,
        connected: false,
        needsReconnect: true,
        reconnectRequired: true,
        action: 'reconnect',
        code: 'GMAIL_REAUTH_REQUIRED',
        status: 'REVOKED',
        error: message,
        message,
        reconnectUrl: '/api/gmail/auth',
    };
}

function sendGmailError(res, error, fallbackError) {
    if (isRevokedTokenError(error) || getGmailErrorStatus(error) === 401) {
        return res.status(401).json(buildReconnectPayload(error));
    }

    if (
        error?.code === 'GMAIL_NOT_CONNECTED' ||
        error?.message === 'Gmail not connected'
    ) {
        return res.status(400).json({
            success: false,
            code: 'GMAIL_NOT_CONNECTED',
            needsReconnect: true,
            action: 'connect',
            error: 'Gmail not connected. Please connect your Gmail first.',
        });
    }

    if (error?.code === 'INVALID_SYNC_OPTIONS' || error?.status === 400) {
        return res.status(400).json({
            success: false,
            code: error?.code || 'INVALID_SYNC_OPTIONS',
            error: error?.message || 'Invalid sync options.',
        });
    }

    const upstreamStatus = getGmailErrorStatus(error);
    if (upstreamStatus === 429 || error?.code === 429) {
        return res.status(429).json({
            success: false,
            code: 'GMAIL_RATE_LIMITED',
            error: 'Gmail rate limit exceeded after retries. Please try again later.',
            retryAfter: error?.retryAfter || 60,
        });
    }

    if (upstreamStatus !== null && upstreamStatus >= 500 && upstreamStatus <= 599) {
        return res.status(503).json({
            success: false,
            code: 'GMAIL_UPSTREAM_ERROR',
            error: 'Gmail is temporarily unavailable. Please try again shortly.',
        });
    }

    console.error('[Gmail] Error:', error?.message);
    return res.status(500).json({
        success: false,
        error: fallbackError,
    });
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
        const expiresAt = new Date(Date.now() + (tokens.expiry_date || 3600 * 1000));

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
                connectedAt: new Date(),
                status: 'CONNECTED',
                revokedAt: null,
                lastError: null,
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

        const gmailToken = await GmailToken.findOne({ userId: req.user.id });

        if (!gmailToken) {
            return res.json({
                success: true,
                connected: false,
            });
        }

        if (gmailToken.status === 'REVOKED') {
            return res.json({
                success: true,
                connected: false,
                status: 'REVOKED',
                needsReconnect: true,
                reconnectRequired: true,
                action: 'reconnect',
                code: 'GMAIL_REAUTH_REQUIRED',
                email: gmailToken.email,
                message: 'Gmail access was revoked. Please reconnect Gmail to resume syncing.',
            });
        }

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
                if (isRevokedTokenError(refreshError)) {
                    gmailToken.status = 'REVOKED';
                    gmailToken.revokedAt = new Date();
                    gmailToken.lastError = refreshError.message || 'Gmail access was revoked.';
                    try {
                        await gmailToken.save();
                    } catch {
                        await markGmailConnectionRevoked(req.user.id, refreshError.message);
                    }
                    return res.json({
                        success: true,
                        connected: false,
                        status: 'REVOKED',
                        needsReconnect: true,
                        reconnectRequired: true,
                        action: 'reconnect',
                        code: 'GMAIL_REAUTH_REQUIRED',
                        email: gmailToken.email,
                        message: 'Gmail access was revoked. Please reconnect Gmail to resume syncing.',
                    });
                }

                // Refresh failed, user needs to reconnect
                await GmailToken.deleteOne({ userId: req.user.id });
                return res.json({
                    success: true,
                    connected: false,
                    needsReconnect: true,
                    action: 'reconnect',
                    message: 'Token expired, please reconnect',
                });
            }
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
        const maxResults = normalizeMaxResults(req.query.maxResults ?? req.query.limit);
        const pageToken = normalizePageToken(req.query.pageToken);
        const daysBack = normalizeDaysBack(req.query.daysBack);
        const keywords = req.query.keywords
            ? String(req.query.keywords).split(',').map(k => k.trim()).filter(Boolean)
            : undefined;

        const result = await fetchTransactionalEmails(req.user.id, {
            maxResults,
            pageToken,
            daysBack,
            keywords,
        });

        res.json({
            success: true,
            ...result,
        });
    } catch (error) {
        if (isRevokedTokenError(error) && error?.code !== 'GMAIL_REAUTH_REQUIRED') {
            await markGmailConnectionRevoked(req.user?.id, error?.message);
        }
        return sendGmailError(res, error, 'Failed to fetch emails');
    }
};

/**
 * Fetch, parse, and stage subscription candidates for a user's Gmail account.
 * Overlapping scans skip already-processed messageIds and return page metadata.
 */
export const syncGmailForUser = async (userId, options = {}) => {
    const daysBack = normalizeDaysBack(options.daysBack);
    const pageToken = normalizePageToken(options.pageToken);
    const maxResults = normalizeMaxResults(options.maxResults);
    const keywords = Array.isArray(options.keywords) && options.keywords.length > 0
        ? options.keywords
        : undefined;

    const fetchResult = await fetchTransactionalEmails(userId, {
        daysBack,
        pageToken,
        maxResults,
        keywords,
        skipProcessed: true,
        retry: options.retry,
    });

    const emails = Array.isArray(fetchResult?.emails) ? fetchResult.emails : [];
    let saveResult = { saved: 0, skipped: 0, errors: 0, lowConfidence: 0, details: [] };

    if (emails.length > 0) {
        const parsed = parseEmailsService(emails);
        // The parser uses the message date as a placeholder; renewal is confirmed in review.
        for (const email of parsed) {
            if (email?.extractedData) {
                email.extractedData.renewalDate = null;
            }
        }
        saveResult = await saveCandidates(parsed, userId);
    }

    const skippedDuplicatesCount =
        (fetchResult?.skippedDuplicatesCount || 0) + (saveResult?.skipped || 0);
    const nextPageToken = fetchResult?.nextPageToken || null;

    return {
        daysBack,
        maxResults,
        pageToken: pageToken || null,
        nextPageToken,
        hasMore: Boolean(nextPageToken),
        scannedCount: fetchResult?.scannedCount ?? (emails.length + skippedDuplicatesCount),
        newCandidatesCount: saveResult?.saved ?? 0,
        skippedDuplicatesCount,
        totalEstimate: fetchResult?.totalEstimate ?? 0,
        skippedLowConfidenceCount: saveResult?.lowConfidence ?? 0,
        errorCount: saveResult?.errors ?? 0,
    };
};

/**
 * Sync Gmail subscriptions with date range and cursor pagination.
 * GET/POST /api/gmail/sync
 */
export const syncGmail = async (req, res) => {
    try {
        if (!req.user?.id) {
            return res.status(401).json({
                success: false,
                error: 'Authentication required',
            });
        }

        const options = parseSyncOptions(req);
        const result = await syncGmailForUser(req.user.id, options);

        res.json({
            success: true,
            ...result,
        });
    } catch (error) {
        if (isRevokedTokenError(error) && error?.code !== 'GMAIL_REAUTH_REQUIRED') {
            await markGmailConnectionRevoked(req.user?.id, error?.message);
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
        if (Array.isArray(req.body?.emails)) {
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
        const maxResults = normalizeMaxResults(req.query.maxResults ?? req.query.limit);
        const pageToken = normalizePageToken(req.query.pageToken);
        const daysBack = normalizeDaysBack(req.query.daysBack);

        // Fetch emails first
        const fetchResult = await fetchTransactionalEmails(req.user.id, {
            maxResults,
            pageToken,
            daysBack,
        });

        if (!fetchResult.emails || fetchResult.emails.length === 0) {
            return res.json({
                success: true,
                parsed: [],
                message: 'No emails to parse',
                nextPageToken: fetchResult.nextPageToken || null,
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
        if (isRevokedTokenError(error) && error?.code !== 'GMAIL_REAUTH_REQUIRED') {
            await markGmailConnectionRevoked(req.user?.id, error?.message);
        }
        return sendGmailError(res, error, 'Failed to parse emails');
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
            const maxResults = normalizeMaxResults(req.query.maxResults ?? req.query.limit ?? 50);
            const pageToken = normalizePageToken(req.query.pageToken);
            const daysBack = normalizeDaysBack(req.query.daysBack);
            const { emails } = await fetchTransactionalEmails(req.user.id, {
                maxResults,
                pageToken,
                daysBack,
            });
            if (!emails || emails.length === 0) {
                return res.json({
                    success: true,
                    saved: 0,
                    skipped: 0,
                    message: 'No emails to process',
                });
            }
            parsed = parseEmailsService(filterSelected(emails));
            // The current parser guesses the renewal from the message date or today's date.
            for (const email of parsed) {
                if (email.extractedData) email.extractedData.renewalDate = null;
            }
        }
        const result = await saveCandidates(parsed, req.user.id);

        res.json({
            success: true,
            ...result,
        });
    } catch (error) {
        if (isRevokedTokenError(error) && error?.code !== 'GMAIL_REAUTH_REQUIRED') {
            await markGmailConnectionRevoked(req.user?.id, error?.message);
        }
        return sendGmailError(res, error, 'Failed to stage Gmail candidates');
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
