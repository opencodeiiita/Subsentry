import { google } from 'googleapis';
import crypto from 'crypto';

/**
 * Gmail OAuth Configuration
 * Enforces read-only scope for user security
 */

// STRICTLY read-only scope - never request write/delete/send permissions
// Also request email scope to get user's email address
const GMAIL_SCOPES = [
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/userinfo.email',
];

// Encryption settings for token storage
const ENCRYPTION_ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const AUTH_TAG_LENGTH = 16;
const KEY_VERSION_PREFIX = 'v2';
const HEX_64_REGEX = /^[0-9a-fA-F]{64}$/;
const HEX_EVEN_REGEX = /^[0-9a-fA-F]*$/;

const parseHexKey = (rawValue, envName, { required = false } = {}) => {
    const trimmed = typeof rawValue === 'string' ? rawValue.trim() : '';
    if (!trimmed) {
        if (required) {
            throw new Error(
                `${envName} is required and must be a 64-character hex string (32 bytes)`
            );
        }
        return null;
    }

    if (!HEX_64_REGEX.test(trimmed)) {
        throw new Error(
            `${envName} is invalid: must be exactly 64 hexadecimal characters (32 bytes)`
        );
    }

    return Buffer.from(trimmed, 'hex');
};

/**
 * Get active 32-byte encryption key from environment (fail fast if invalid/missing)
 */
export const getEncryptionKey = () => {
    return parseHexKey(process.env.TOKEN_ENCRYPTION_KEY, 'TOKEN_ENCRYPTION_KEY', {
        required: true,
    });
};

/**
 * Get optional previous 32-byte encryption key used during zero-downtime key rotation
 */
export const getPreviousEncryptionKey = () => {
    return parseHexKey(
        process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS,
        'TOKEN_ENCRYPTION_KEY_PREVIOUS',
        { required: false }
    );
};

/**
 * Validate encryption environment configuration eagerly on startup
 */
export const validateEncryptionConfig = () => {
    getEncryptionKey();
    getPreviousEncryptionKey();
};

/**
 * Create OAuth2 client instance
 */
export const createOAuth2Client = () => {
    return new google.auth.OAuth2(
        process.env.GOOGLE_CLIENT_ID,
        process.env.GOOGLE_CLIENT_SECRET,
        process.env.GOOGLE_REDIRECT_URI || 'http://localhost:5000/api/gmail/callback'
    );
};

/**
 * Generate OAuth authorization URL
 * @param {string} state - CSRF protection state parameter
 */
export const generateAuthUrl = (state) => {
    const oauth2Client = createOAuth2Client();

    return oauth2Client.generateAuthUrl({
        access_type: 'offline', // Get refresh token
        scope: GMAIL_SCOPES,
        state: state,
        prompt: 'consent', // Force consent to ensure refresh token
    });
};

/**
 * Exchange authorization code for tokens
 * @param {string} code - Authorization code from callback
 */
export const exchangeCodeForTokens = async (code) => {
    const oauth2Client = createOAuth2Client();
    const { tokens } = await oauth2Client.getToken(code);
    return tokens;
};

/**
 * Get user email from Gmail API profile
 * @param {string} accessToken - Valid access token
 */
export const getUserEmail = async (accessToken) => {
    const oauth2Client = createOAuth2Client();
    oauth2Client.setCredentials({ access_token: accessToken });

    // Use Gmail API to get profile (includes email)
    const gmail = google.gmail({ version: 'v1', auth: oauth2Client });
    const { data } = await gmail.users.getProfile({ userId: 'me' });
    return data.emailAddress;
};

/**
 * Refresh access token using refresh token
 * @param {string} refreshToken - Stored refresh token (encrypted)
 */
export const refreshAccessToken = async (refreshToken) => {
    const oauth2Client = createOAuth2Client();
    const decryptedRefreshToken = decryptToken(refreshToken);

    oauth2Client.setCredentials({ refresh_token: decryptedRefreshToken });
    const { credentials } = await oauth2Client.refreshAccessToken();
    return credentials;
};

/**
 * Encrypt token for secure database storage using versioned ciphertext envelope
 * @param {string} token - Plain text token
 */
export const encryptToken = (token) => {
    if (typeof token !== 'string' || token.length === 0) {
        throw new Error('Token to encrypt must be a non-empty string');
    }

    const key = getEncryptionKey();
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ENCRYPTION_ALGORITHM, key, iv);

    let encrypted = cipher.update(token, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag();

    // Versioned format: v2:<iv>:<authTag>:<encryptedData>
    return `${KEY_VERSION_PREFIX}:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
};

const decryptPayloadWithKey = (key, ivHex, authTagHex, encryptedData) => {
    if (
        !HEX_EVEN_REGEX.test(ivHex) ||
        ivHex.length !== IV_LENGTH * 2 ||
        !HEX_EVEN_REGEX.test(authTagHex) ||
        authTagHex.length !== AUTH_TAG_LENGTH * 2 ||
        !encryptedData ||
        encryptedData.length % 2 !== 0 ||
        !HEX_EVEN_REGEX.test(encryptedData)
    ) {
        throw new Error('Invalid encrypted token format');
    }

    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');
    const decipher = crypto.createDecipheriv(ENCRYPTION_ALGORITHM, key, iv);
    decipher.setAuthTag(authTag);

    let decrypted = decipher.update(encryptedData, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
};

/**
 * Decrypt token and indicate whether it should be lazily re-encrypted under the current key
 * @param {string} encryptedToken - Encrypted token string (v2 or legacy unprefixed)
 * @returns {{ plaintext: string, needsReencryption: boolean }}
 */
export const decryptTokenWithInfo = (encryptedToken) => {
    if (typeof encryptedToken !== 'string' || !encryptedToken) {
        throw new Error('Invalid encrypted token format');
    }

    const parts = encryptedToken.split(':');
    let isLegacy = false;
    let ivHex;
    let authTagHex;
    let encryptedData;

    if (parts.length === 4 && parts[0] === KEY_VERSION_PREFIX) {
        [, ivHex, authTagHex, encryptedData] = parts;
    } else if (parts.length === 3) {
        isLegacy = true;
        [ivHex, authTagHex, encryptedData] = parts;
    } else {
        throw new Error('Invalid encrypted token format');
    }

    const primaryKey = getEncryptionKey();
    try {
        return {
            plaintext: decryptPayloadWithKey(primaryKey, ivHex, authTagHex, encryptedData),
            needsReencryption: isLegacy,
        };
    } catch (primaryError) {
        if (primaryError.message === 'Invalid encrypted token format') {
            throw primaryError;
        }
        const previousKey = getPreviousEncryptionKey();
        if (!previousKey) {
            throw new Error(`Invalid encrypted token: ${primaryError.message}`);
        }
        try {
            return {
                plaintext: decryptPayloadWithKey(previousKey, ivHex, authTagHex, encryptedData),
                needsReencryption: true,
            };
        } catch (prevError) {
            throw new Error(`Invalid encrypted token: ${prevError.message}`);
        }
    }
};

/**
 * Decrypt token from database storage
 * @param {string} encryptedToken - Encrypted token string
 */
export const decryptToken = (encryptedToken) => {
    return decryptTokenWithInfo(encryptedToken).plaintext;
};

/**
 * Lazily re-encrypts any GmailToken credentials encrypted under legacy format or previous key
 * @param {object} gmailToken - Mongoose document with accessToken, refreshToken, and save()
 * @returns {Promise<{ accessToken: string, refreshToken: string, rotated: boolean }>}
 */
export const rotateStoredTokensIfNeeded = async (gmailToken) => {
    const accessInfo = decryptTokenWithInfo(gmailToken.accessToken);
    const refreshInfo = decryptTokenWithInfo(gmailToken.refreshToken);
    let rotated = false;

    if (accessInfo.needsReencryption) {
        gmailToken.accessToken = encryptToken(accessInfo.plaintext);
        rotated = true;
    }
    if (refreshInfo.needsReencryption) {
        gmailToken.refreshToken = encryptToken(refreshInfo.plaintext);
        rotated = true;
    }

    if (rotated && typeof gmailToken.save === 'function') {
        await gmailToken.save();
    }

    return {
        accessToken: accessInfo.plaintext,
        refreshToken: refreshInfo.plaintext,
        rotated,
    };
};

/**
 * Generate secure state for CSRF protection
 */
export const generateState = () => {
    return crypto.randomBytes(32).toString('hex');
};

/**
 * Search emails using Gmail API with query
 * @param {string} accessToken - Valid access token
 * @param {string} query - Gmail search query
 * @param {number} maxResults - Maximum results to return (default 20)
 * @param {string} pageToken - Token for pagination (optional)
 */
export const searchEmails = async (accessToken, query, maxResults = 20, pageToken = null) => {
    const oauth2Client = createOAuth2Client();
    oauth2Client.setCredentials({ access_token: accessToken });

    const gmail = google.gmail({ version: 'v1', auth: oauth2Client });

    const params = {
        userId: 'me',
        q: query,
        maxResults: Math.min(maxResults, 100), // Cap at 100
    };

    if (pageToken) {
        params.pageToken = pageToken;
    }

    const { data } = await gmail.users.messages.list(params);

    return {
        messages: data.messages || [],
        nextPageToken: data.nextPageToken || null,
        resultSizeEstimate: data.resultSizeEstimate || 0,
    };
};

/**
 * Get email metadata (subject, sender, timestamp)
 * @param {string} accessToken - Valid access token
 * @param {string} messageId - Gmail message ID
 */
export const getEmailMetadata = async (accessToken, messageId) => {
    const oauth2Client = createOAuth2Client();
    oauth2Client.setCredentials({ access_token: accessToken });

    const gmail = google.gmail({ version: 'v1', auth: oauth2Client });

    // Only fetch metadata, not full body
    const { data } = await gmail.users.messages.get({
        userId: 'me',
        id: messageId,
        format: 'metadata',
        metadataHeaders: ['Subject', 'From', 'Date'],
    });

    // Parse headers
    const headers = data.payload?.headers || [];
    const getHeader = (name) => headers.find(h => h.name === name)?.value || '';

    return {
        messageId: data.id,
        threadId: data.threadId,
        subject: getHeader('Subject'),
        sender: getHeader('From'),
        timestamp: getHeader('Date'),
        internalDate: data.internalDate,
        snippet: data.snippet,
    };
};

export { GMAIL_SCOPES };

