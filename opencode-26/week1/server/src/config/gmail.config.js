import { google } from 'googleapis';
import crypto from 'crypto';

/**
 * Gmail OAuth Configuration
 * Enforces read-only scope and strict 32-byte AES-256-GCM token encryption
 */

// STRICTLY read-only scope - never request write/delete/send permissions
// Also request email scope to get user's email address
const GMAIL_SCOPES = [
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/userinfo.email',
];

// Encryption settings for token storage
const ENCRYPTION_ALGORITHM = 'aes-256-gcm';
const CIPHERTEXT_VERSION = 'v2';
const IV_LENGTH = 16;
const AUTH_TAG_LENGTH = 16;
const HEX_KEY_REGEX = /^[0-9a-fA-F]{64}$/;
const HEX_STRING_REGEX = /^[0-9a-fA-F]+$/;

/**
 * Parse and strictly validate a 32-byte (64 hex character) encryption key
 * @param {string | undefined} rawKey
 * @param {string} envName
 * @returns {Buffer}
 */
export const parseEncryptionKey = (rawKey, envName = 'TOKEN_ENCRYPTION_KEY') => {
    if (typeof rawKey !== 'string' || !rawKey.trim()) {
        throw new Error(
            `Missing required ${envName}: must be a 64-character hexadecimal string (32 bytes). Generate one with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
        );
    }

    const normalized = rawKey.trim();
    if (!HEX_KEY_REGEX.test(normalized)) {
        throw new Error(
            `Invalid ${envName}: must be exactly 64 valid hexadecimal characters (32 bytes)`
        );
    }

    const keyBuffer = Buffer.from(normalized, 'hex');
    if (keyBuffer.length !== 32) {
        throw new Error(`Invalid ${envName}: decoded key must be exactly 32 bytes`);
    }

    return keyBuffer;
};

/**
 * Get active primary 32-byte encryption key from environment
 * Fails fast if missing, non-hex, or not 32 bytes
 * @returns {Buffer}
 */
export const getEncryptionKey = () => {
    return parseEncryptionKey(process.env.TOKEN_ENCRYPTION_KEY, 'TOKEN_ENCRYPTION_KEY');
};

/**
 * Get optional previous 32-byte encryption key for key rotation
 * @returns {Buffer | null}
 */
export const getPreviousEncryptionKey = () => {
    const rawPrevious = process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
    if (rawPrevious === undefined || rawPrevious === null || rawPrevious.trim() === '') {
        return null;
    }
    return parseEncryptionKey(rawPrevious, 'TOKEN_ENCRYPTION_KEY_PREVIOUS');
};

/**
 * Validate encryption environment configuration on server startup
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
 * Encrypt token for secure database storage using versioned envelope format
 * Format: v2:<ivHex>:<authTagHex>:<encryptedHex>
 * @param {string} token - Plain text token
 */
export const encryptToken = (token) => {
    if (typeof token !== 'string' || !token) {
        throw new Error('Token to encrypt must be a non-empty string');
    }

    const key = getEncryptionKey();
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ENCRYPTION_ALGORITHM, key, iv, {
        authTagLength: AUTH_TAG_LENGTH,
    });

    let encrypted = cipher.update(token, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag();

    return `${CIPHERTEXT_VERSION}:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
};

const parseCipherEnvelope = (encryptedToken) => {
    if (typeof encryptedToken !== 'string' || !encryptedToken.trim()) {
        throw new Error('Invalid encrypted token format');
    }

    const parts = encryptedToken.trim().split(':');
    let isVersioned = false;
    let ivHex;
    let authTagHex;
    let encryptedData;

    if (parts.length === 4 && parts[0] === CIPHERTEXT_VERSION) {
        isVersioned = true;
        [, ivHex, authTagHex, encryptedData] = parts;
    } else if (parts.length === 3) {
        [ivHex, authTagHex, encryptedData] = parts;
    } else {
        throw new Error('Invalid encrypted token format');
    }

    if (
        !HEX_STRING_REGEX.test(ivHex) ||
        ivHex.length !== IV_LENGTH * 2 ||
        !HEX_STRING_REGEX.test(authTagHex) ||
        authTagHex.length !== AUTH_TAG_LENGTH * 2 ||
        !encryptedData ||
        encryptedData.length % 2 !== 0 ||
        !HEX_STRING_REGEX.test(encryptedData)
    ) {
        throw new Error('Invalid encrypted token format');
    }

    return {
        isVersioned,
        iv: Buffer.from(ivHex, 'hex'),
        authTag: Buffer.from(authTagHex, 'hex'),
        encryptedData,
    };
};

const decryptWithKey = (envelope, key) => {
    const decipher = crypto.createDecipheriv(ENCRYPTION_ALGORITHM, key, envelope.iv, {
        authTagLength: AUTH_TAG_LENGTH,
    });
    decipher.setAuthTag(envelope.authTag);

    let decrypted = decipher.update(envelope.encryptedData, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
};

/**
 * Decrypt token and indicate whether it should be lazily re-encrypted
 * @param {string} encryptedToken
 * @returns {{ plaintext: string, rotated: boolean, needsReEncrypt: boolean }}
 */
export const decryptTokenWithMetadata = (encryptedToken) => {
    const primaryKey = getEncryptionKey();
    const previousKey = getPreviousEncryptionKey();
    const envelope = parseCipherEnvelope(encryptedToken);

    try {
        const plaintext = decryptWithKey(envelope, primaryKey);
        return {
            plaintext,
            rotated: false,
            needsReEncrypt: !envelope.isVersioned,
        };
    } catch (primaryError) {
        if (!previousKey) {
            throw primaryError;
        }
    }

    try {
        const plaintext = decryptWithKey(envelope, previousKey);
        return {
            plaintext,
            rotated: true,
            needsReEncrypt: true,
        };
    } catch {
        throw new Error('Failed to decrypt token with active or previous encryption key');
    }
};

/**
 * Decrypt token from database storage (supports v2:<iv>:<tag>:<cipher> and legacy <iv>:<tag>:<cipher>)
 * @param {string} encryptedToken - Encrypted token string
 * @returns {string}
 */
export const decryptToken = (encryptedToken) => {
    return decryptTokenWithMetadata(encryptedToken).plaintext;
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

export { GMAIL_SCOPES, CIPHERTEXT_VERSION };
