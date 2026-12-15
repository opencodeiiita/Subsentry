import { GmailToken } from '../models/GmailToken.js';
import {
    searchEmails,
    getEmailMetadata,
    decryptTokenWithMetadata,
    refreshAccessToken,
    encryptToken,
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

/**
 * Build Gmail search query from keywords
 * Uses OR to match any keyword
 */
const buildSearchQuery = (keywords = SUBSCRIPTION_KEYWORDS) => {
    return keywords.map(k => `(${k})`).join(' OR ');
};

/**
 * Lazily re-encrypt stored refresh token if it was encrypted with a previous key or legacy format
 */
const rotateRefreshTokenIfNeeded = (gmailToken) => {
    const refreshResult = decryptTokenWithMetadata(gmailToken.refreshToken);
    if (refreshResult.needsReEncrypt) {
        gmailToken.refreshToken = encryptToken(refreshResult.plaintext);
        return true;
    }
    return false;
};

/**
 * Get valid access token for user, refreshing and lazily re-encrypting if needed
 * @param {string} userId - User ID
 * @param {boolean} forceRefresh - Force token refresh
 * @returns {Object} - { accessToken, gmailToken }
 */
const getValidAccessToken = async (userId, forceRefresh = false) => {
    const gmailToken = await GmailToken.findOne({ userId });

    if (!gmailToken) {
        throw new Error('Gmail not connected');
    }

    const invalidateToken = async (reason) => {
        await GmailToken.deleteOne({ userId });
        throw new Error(reason || 'Stored Gmail token is invalid. Please reconnect Gmail.');
    };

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
            newTokens = await refreshAccessToken(gmailToken.refreshToken);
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

        // Update stored access token with active encryption key
        gmailToken.accessToken = encryptToken(newTokens.access_token);
        gmailToken.expiresAt = new Date(newTokens.expiry_date || Date.now() + 3600 * 1000);
        try {
            rotateRefreshTokenIfNeeded(gmailToken);
        } catch {
            // Preserve existing refreshToken if re-encryption check fails unexpectedly
        }
        await gmailToken.save();

        console.log('[Gmail] Token refreshed, new expiry:', gmailToken.expiresAt);
        return { accessToken: newTokens.access_token, gmailToken };
    }

    // Decrypt and lazily re-encrypt existing tokens if rotated or legacy format
    let accessResult;
    try {
        accessResult = decryptTokenWithMetadata(gmailToken.accessToken);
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

    let didRotate = false;
    if (accessResult.needsReEncrypt) {
        gmailToken.accessToken = encryptToken(accessResult.plaintext);
        didRotate = true;
    }
    try {
        if (rotateRefreshTokenIfNeeded(gmailToken)) {
            didRotate = true;
        }
    } catch {
        // Refresh token validation will occur on next refresh
    }

    if (didRotate) {
        await gmailToken.save();
    }

    return { accessToken: accessResult.plaintext, gmailToken };
};

/**
 * Fetch subscription-related emails
 * @param {string} userId - User ID
 * @param {Object} options - Fetch options
 * @param {number} options.maxResults - Max emails to return (default 20)
 * @param {string} options.pageToken - Pagination token
 * @param {string[]} options.keywords - Custom keywords (optional)
 */
export const fetchTransactionalEmails = async (userId, options = {}) => {
    const {
        maxResults = 20,
        pageToken = null,
        keywords = SUBSCRIPTION_KEYWORDS
    } = options;

    // Helper function to perform the search
    const performSearch = async (forceRefresh = false) => {
        const { accessToken } = await getValidAccessToken(userId, forceRefresh);
        const query = buildSearchQuery(keywords);
        return { accessToken, searchResult: await searchEmails(accessToken, query, maxResults, pageToken) };
    };

    let accessToken;
    let searchResult;

    try {
        // First attempt
        const result = await performSearch(false);
        accessToken = result.accessToken;
        searchResult = result.searchResult;
    } catch (error) {
        // If Invalid Credentials, force refresh and retry
        if (error.message?.includes('Invalid Credentials')) {
            console.log('[Gmail] Invalid credentials, forcing token refresh and retrying...');
            const result = await performSearch(true);
            accessToken = result.accessToken;
            searchResult = result.searchResult;
        } else {
            throw error;
        }
    }

    if (!searchResult.messages || searchResult.messages.length === 0) {
        return {
            emails: [],
            nextPageToken: null,
            totalEstimate: 0,
            message: 'No subscription-related emails found',
        };
    }

    // Fetch metadata for each email
    const emails = await Promise.all(
        searchResult.messages.map(async (msg) => {
            try {
                return await getEmailMetadata(accessToken, msg.id);
            } catch (error) {
                // Skip emails that fail to fetch
                return null;
            }
        })
    );

    // Filter out failed fetches
    const validEmails = emails.filter(email => email !== null);

    return {
        emails: validEmails,
        nextPageToken: searchResult.nextPageToken,
        totalEstimate: searchResult.resultSizeEstimate,
    };
};

export { SUBSCRIPTION_KEYWORDS, buildSearchQuery };
