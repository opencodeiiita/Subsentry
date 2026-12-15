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
 * Get valid access token for user, refreshing if needed
 * @param {string} userId - User ID
 * @param {boolean} forceRefresh - Force token refresh
 * @returns {Object} - { accessToken, gmailToken }
 */

const getValidAccessToken = async (userId, forceRefresh = false) => {
    const gmailToken = await GmailToken.findOne({ userId });

    if (!gmailToken) {
        throw new Error('Gmail account not connected');
    }

    const invalidateToken = async (message) => {
        gmailToken.isActive = false;
        await gmailToken.save();
        throw new Error(message);
    };

    const isExpired =
        !gmailToken.expiresAt ||
        new Date(gmailToken.expiresAt) <= new Date();

    console.log('[Gmail] Token check:', {
        expiresAt: gmailToken.expiresAt,
        isExpired,
        forceRefresh,
        now: new Date().toISOString(),
    });

    // Refresh expired access tokens.
    if (isExpired || forceRefresh) {
        console.log('[Gmail] Refreshing token...');

        let newTokens;

        try {
            const refreshResult = decryptTokenWithMetadata(
                gmailToken.refreshToken
            );

            // Re-encrypt refresh token if previous key or legacy format was used.
            if (refreshResult.needsReEncryption) {
                gmailToken.refreshToken = encryptToken(
                    refreshResult.token
                );
            }

            newTokens = await refreshAccessToken(
                gmailToken.refreshToken
            );
        } catch (error) {
            if (
                error?.message?.includes('Invalid encrypted token') ||
                error?.message?.includes('Unsupported state')
            ) {
                return invalidateToken(
                    'Stored Gmail token is invalid. Please reconnect Gmail.'
                );
            }

            throw error;
        }

        gmailToken.accessToken = encryptToken(newTokens.access_token);
        gmailToken.expiresAt = new Date(
            newTokens.expiry_date || Date.now() + 3600 * 1000
        );

        await gmailToken.save();

        console.log(
            '[Gmail] Token refreshed, new expiry:',
            gmailToken.expiresAt
        );

        return {
            accessToken: newTokens.access_token,
            gmailToken,
        };
    }

    // Decrypt existing access token.
    try {
        const result = decryptTokenWithMetadata(
            gmailToken.accessToken
        );

        if (result.needsReEncryption) {
            gmailToken.accessToken = encryptToken(result.token);
            await gmailToken.save();
        }

        return {
            accessToken: result.token,
            gmailToken,
        };
    } catch (error) {
        if (
            error?.message?.includes('Invalid encrypted token') ||
            error?.message?.includes('Unsupported state')
        ) {
            return invalidateToken(
                'Stored Gmail token is invalid. Please reconnect Gmail.'
            );
        }

        throw error;
    }
};
