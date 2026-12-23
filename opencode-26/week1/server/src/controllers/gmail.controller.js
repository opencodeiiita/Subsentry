import mongoose from 'mongoose';
import { GmailToken } from '../models/GmailToken.js';
import { OAuthState, OAUTH_STATE_TTL_MS } from '../models/OAuthState.js';
import { SubscriptionCandidate } from '../models/SubscriptionCandidate.js';
import {
    generateAuthUrl,
    exchangeCodeForTokens,
    getUserEmail,
    refreshAccessToken,
    encryptToken,
    decryptToken,
    generateState,
} from '../config/gmail.config.js';
import { fetchTransactionalEmails } from '../services/emailFetcher.js';
import { parseEmails as parseEmailsService, parseAndGroupByService } from '../services/emailParser.js';
import {
    saveEmailSubscriptions,
    saveCandidates,
    approveCandidate,
    rejectCandidate,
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
                // Refresh failed, user needs to reconnect
                await GmailToken.deleteOne({ userId: req.user.id });
                return res.json({
                    success: true,
                    connected: false,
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
        const maxResults = Math.min(parseInt(req.query.limit) || 20, 100);
        const pageToken = req.query.pageToken || null;
        const keywords = req.query.keywords
            ? req.query.keywords.split(',').map(k => k.trim())
            : undefined;

        const result = await fetchTransactionalEmails(req.user.id, {
            maxResults,
            pageToken,
            keywords,
        });

        res.json({
            success: true,
            ...result,
        });
    } catch (error) {
        // Handle specific error cases
        if (error.message === 'Gmail not connected') {
            return res.status(400).json({
                success: false,
                error: 'Gmail not connected. Please connect your Gmail first.',
            });
        }

        // Handle rate limiting
        if (error.code === 429 || error.message?.includes('Rate Limit')) {
            return res.status(429).json({
                success: false,
                error: 'Rate limit exceeded. Please try again later.',
                retryAfter: 60,
            });
        }

        res.status(500).json({
            success: false,
            error: 'Failed to fetch emails',
        });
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

        if (error.message === 'Gmail not connected') {
            return res.status(400).json({
                success: false,
                error: 'Gmail not connected. Please connect your Gmail first.',
            });
        }

        res.status(500).json({
            success: false,
            error: 'Failed to parse emails',
        });
    }
};

/**
 * Save subscriptions from parsed emails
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

        // Option 1: Use provided parsed emails from request body
        let parsedEmails = req.body.parsedEmails;

        // Option 2: Fetch and parse if not provided
        if (!parsedEmails || !Array.isArray(parsedEmails) || parsedEmails.length === 0) {
            const maxResults = Math.min(parseInt(req.query.limit) || 50, 100);

            const fetchResult = await fetchTransactionalEmails(req.user.id, {
                maxResults,
            });

            if (!fetchResult.emails || fetchResult.emails.length === 0) {
                return res.json({
                    success: true,
                    saved: 0,
                    skipped: 0,
                    message: 'No emails to process',
                });
            }

            parsedEmails = parseEmailsService(fetchResult.emails);
        }

        // Optional filter when user verifies specific emails in Settings UI
        if (Array.isArray(req.body?.messageIds) && req.body.messageIds.length > 0) {
            const allowedIds = new Set(req.body.messageIds.map(String));
            parsedEmails = parsedEmails.filter((item) => allowedIds.has(String(item.messageId)));
        }

        // V2: Save as Candidates
        // We detect if it's V2 by the presence of 'vendorName' (from new parser)
        // or we just default to V2 for improved flow
        let result;
        if (parsedEmails.length > 0 && (parsedEmails[0].vendorName || parsedEmails[0].confidenceScore !== undefined)) {
            console.log('[Gmail Controller] Using V2 Candidate Saving');
            result = await saveCandidates(parsedEmails, req.user.id);
        } else {
            console.log('[Gmail Controller] Using Legacy Subscription Saving');
            // Check if we can re-parse legacy format to new format?
            // For now, fallback
            result = await saveEmailSubscriptions(parsedEmails, req.user.id);
        }

        res.json({
            success: true,
            ...result,
        });
    } catch (error) {
        console.error('[Save Subscriptions] ERROR:', error.message);

        if (error.message === 'Gmail not connected') {
            return res.status(400).json({
                success: false,
                error: 'Gmail not connected. Please connect your Gmail first.',
            });
        }

        res.status(500).json({
            success: false,
            error: 'Failed to save subscriptions',
        });
    }
};

const ALLOWED_CANDIDATE_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'MERGED'];

/**
 * List parsed subscription candidates for review
 * GET /api/gmail/candidates?status=PENDING
 */
export const listCandidates = async (req, res) => {
    try {
        if (!req.user?.id) {
            return res.status(401).json({
                success: false,
                error: 'Authentication required',
            });
        }

        const requestedStatus = typeof req.query.status === 'string'
            ? req.query.status.trim().toUpperCase()
            : 'PENDING';

        const filter = { userId: req.user.id };
        if (requestedStatus !== 'ALL') {
            if (!ALLOWED_CANDIDATE_STATUSES.includes(requestedStatus)) {
                return res.status(400).json({
                    success: false,
                    error: `Invalid status filter. Allowed values: ${ALLOWED_CANDIDATE_STATUSES.join(', ')}, ALL`,
                });
            }
            filter.status = requestedStatus;
        }

        const candidates = await SubscriptionCandidate.find(filter)
            .select('messageId vendorName rawVendor vendorIcon confidenceScore extractedData status signals metadata createdAt updatedAt')
            .sort({ confidenceScore: -1, createdAt: -1 })
            .lean();

        res.json({
            success: true,
            count: candidates.length,
            candidates,
        });
    } catch (error) {
        console.error('[List Candidates] ERROR:', error.message);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch candidates',
        });
    }
};

/**
 * Approve a single subscription candidate
 * POST /api/gmail/candidates/:id/approve
 */
export const approveCandidateEndpoint = async (req, res) => {
    try {
        if (!req.user?.id) {
            return res.status(401).json({
                success: false,
                error: 'Authentication required',
            });
        }

        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({
                success: false,
                error: 'Invalid candidate ID',
            });
        }

        const overrides = {
            name: req.body?.name,
            amount: req.body?.amount,
            currency: req.body?.currency,
            billingCycle: req.body?.billingCycle,
            category: req.body?.category,
            renewalDate: req.body?.renewalDate,
        };

        const result = await approveCandidate(id, req.user.id, overrides);
        if (!result.ok) {
            return res.status(result.statusCode).json({
                success: false,
                error: result.error,
                ...(result.missingFields ? { missingFields: result.missingFields } : {}),
            });
        }

        return res.status(result.statusCode).json({
            success: true,
            ...result,
        });
    } catch (error) {
        console.error('[Approve Candidate] ERROR:', error.message);
        res.status(500).json({
            success: false,
            error: 'Failed to approve candidate',
        });
    }
};

/**
 * Reject a single subscription candidate
 * POST /api/gmail/candidates/:id/reject
 */
export const rejectCandidateEndpoint = async (req, res) => {
    try {
        if (!req.user?.id) {
            return res.status(401).json({
                success: false,
                error: 'Authentication required',
            });
        }

        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({
                success: false,
                error: 'Invalid candidate ID',
            });
        }

        const result = await rejectCandidate(id, req.user.id);
        if (!result.ok) {
            return res.status(result.statusCode).json({
                success: false,
                error: result.error,
            });
        }

        return res.status(result.statusCode).json({
            success: true,
            ...result,
        });
    } catch (error) {
        console.error('[Reject Candidate] ERROR:', error.message);
        res.status(500).json({
            success: false,
            error: 'Failed to reject candidate',
        });
    }
};

/**
 * Batch approve multiple subscription candidates
 * POST /api/gmail/candidates/batch-approve
 */
export const batchApproveCandidatesEndpoint = async (req, res) => {
    try {
        if (!req.user?.id) {
            return res.status(401).json({
                success: false,
                error: 'Authentication required',
            });
        }

        const { candidateIds, overrides = {} } = req.body || {};
        if (!Array.isArray(candidateIds) || candidateIds.length === 0) {
            return res.status(400).json({
                success: false,
                error: 'candidateIds must be a non-empty array',
            });
        }

        const summary = {
            approved: 0,
            merged: 0,
            skipped: 0,
            errors: 0,
            results: [],
        };

        const uniqueIds = [...new Set(candidateIds.map(String))];
        for (const id of uniqueIds) {
            if (!mongoose.Types.ObjectId.isValid(id)) {
                summary.errors++;
                summary.results.push({ id, ok: false, error: 'Invalid candidate ID' });
                continue;
            }

            const itemOverrides = overrides && typeof overrides === 'object' ? overrides[id] || {} : {};
            const result = await approveCandidate(id, req.user.id, itemOverrides);

            if (!result.ok) {
                summary.errors++;
                summary.results.push({
                    id,
                    ok: false,
                    error: result.error,
                    ...(result.missingFields ? { missingFields: result.missingFields } : {}),
                });
            } else if (result.alreadyProcessed) {
                summary.skipped++;
                summary.results.push({ id, ok: true, status: result.status, alreadyProcessed: true });
            } else if (result.merged) {
                summary.merged++;
                summary.results.push({ id, ok: true, status: 'MERGED', merged: true });
            } else {
                summary.approved++;
                summary.results.push({
                    id,
                    ok: true,
                    status: 'APPROVED',
                    subscriptionId: result.subscription?._id,
                });
            }
        }

        return res.json({
            success: true,
            ...summary,
        });
    } catch (error) {
        console.error('[Batch Approve Candidates] ERROR:', error.message);
        res.status(500).json({
            success: false,
            error: 'Failed to batch approve candidates',
        });
    }
};
