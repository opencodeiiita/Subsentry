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
const ENCRYPTION_VERSION = 'v2';
const KEY_HEX_REGEX = /^[0-9a-fA-F]{64}$/;
const HEX_REGEX = /^[0-9a-fA-F]+$/;
const IV_LENGTH = 16;
const AUTH_TAG_LENGTH = 16;

const parseEncryptionKey = (rawKey, envName) => {
    if (typeof rawKey !== 'string' || !rawKey.trim()) {
        throw new Error(
            `${envName} is required and must be a 64-character hex string (32 bytes).`
        );
    }

    const normalized = rawKey.trim();
    if (!KEY_HEX_REGEX.test(normalized)) {
        throw new Error(
            `${envName} must be exactly 64 valid hexadecimal characters (32 bytes).`
        );
    }

    return Buffer.from(normalized, 'hex');
};

/**
 * Get mandatory 32-byte encryption key from environment
 */
const getEncryptionKey = () => {
    return parseEncryptionKey(process.env.TOKEN_ENCRYPTION_KEY, 'TOKEN_ENCRYPTION_KEY');
};

/**
 * Get optional previous encryption key used during key rotation
 */
const getPreviousEncryptionKey = () => {
    const rawPrevious = process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
    if (typeof rawPrevious !== 'string' || !rawPrevious.trim()) {
        return null;
    }
    return parseEncryptionKey(rawPrevious, 'TOKEN_ENCRYPTION_KEY_PREVIOUS');
};

/**
 * Validate encryption environment configuration on startup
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
 * Encrypt token for secure database storage
 * @param {string} token - Plain text token
 */
export const encryptToken = (token) => {
    const key = getEncryptionKey();
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ENCRYPTION_ALGORITHM, key, iv);

    let encrypted = cipher.update(token, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag();

    // Format: v2:iv:authTag:encryptedData
    return `${ENCRYPTION_VERSION}:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
};

/**
 * Raised when a stored token cannot be decrypted.
 * `code` is 'TOKEN_FORMAT_INVALID' when the stored string is malformed, or
 * 'TOKEN_DECRYPT_FAILED' when its auth tag does not verify under the current
 * or previous key (wrong key, or corrupted ciphertext).
 */
export class TokenDecryptionError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'TokenDecryptionError';
        this.code = code;
    }
}

const parseEncryptedPayload = (encryptedToken) => {
    if (typeof encryptedToken !== 'string' || !encryptedToken) {
        throw new TokenDecryptionError('Invalid encrypted token format', 'TOKEN_FORMAT_INVALID');
    }

    const parts = encryptedToken.split(':');
    let version = null;
    let ivHex;
    let authTagHex;
    let encryptedData;

    if (parts.length === 4 && parts[0] === ENCRYPTION_VERSION) {
        [version, ivHex, authTagHex, encryptedData] = parts;
    } else if (parts.length === 3) {
        [ivHex, authTagHex, encryptedData] = parts;
    } else {
        throw new TokenDecryptionError('Invalid encrypted token format', 'TOKEN_FORMAT_INVALID');
    }

    if (
        !HEX_REGEX.test(ivHex) ||
        ivHex.length !== IV_LENGTH * 2 ||
        !HEX_REGEX.test(authTagHex) ||
        authTagHex.length !== AUTH_TAG_LENGTH * 2 ||
        (encryptedData.length > 0 && (!HEX_REGEX.test(encryptedData) || encryptedData.length % 2 !== 0))
    ) {
        throw new TokenDecryptionError('Invalid encrypted token format', 'TOKEN_FORMAT_INVALID');
    }

    return {
        version,
        iv: Buffer.from(ivHex, 'hex'),
        authTag: Buffer.from(authTagHex, 'hex'),
        encryptedData,
    };
};

const decryptWithKey = (parsed, key) => {
    const decipher = crypto.createDecipheriv(ENCRYPTION_ALGORITHM, key, parsed.iv);
    decipher.setAuthTag(parsed.authTag);

    let decrypted = decipher.update(parsed.encryptedData, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
};

/**
 * Decrypt token and report whether it should be re-encrypted with the current key
 * @param {string} encryptedToken - Encrypted token string
 * @returns {Object} - { plaintext, rotated, reencryptedToken }
 */
export const decryptTokenWithRotation = (encryptedToken) => {
    const currentKey = getEncryptionKey();
    const parsed = parseEncryptedPayload(encryptedToken);

    let plaintext;
    let usedPreviousKey = false;

    try {
        plaintext = decryptWithKey(parsed, currentKey);
    } catch {
        const previousKey = getPreviousEncryptionKey();
        if (!previousKey) {
            throw new TokenDecryptionError(
                'Stored token could not be decrypted with TOKEN_ENCRYPTION_KEY',
                'TOKEN_DECRYPT_FAILED'
            );
        }

        try {
            plaintext = decryptWithKey(parsed, previousKey);
        } catch {
            throw new TokenDecryptionError(
                'Stored token could not be decrypted with TOKEN_ENCRYPTION_KEY or TOKEN_ENCRYPTION_KEY_PREVIOUS',
                'TOKEN_DECRYPT_FAILED'
            );
        }

        usedPreviousKey = true;
    }

    // Tokens in the legacy format are re-encrypted even when the key has not changed
    const rotated = usedPreviousKey || parsed.version !== ENCRYPTION_VERSION;

    return {
        plaintext,
        rotated,
        reencryptedToken: rotated ? encryptToken(plaintext) : encryptedToken,
    };
};

/**
 * Decrypt token from database storage
 * @param {string} encryptedToken - Encrypted token string
 */
export const decryptToken = (encryptedToken) => {
    return decryptTokenWithRotation(encryptedToken).plaintext;
};

/**
 * Decrypt a token stored on a GmailToken document. If it was encrypted with
 * TOKEN_ENCRYPTION_KEY_PREVIOUS or is still in the legacy format, it is
 * re-encrypted with TOKEN_ENCRYPTION_KEY and the document is saved.
 * @param {Object} gmailToken - GmailToken document
 * @param {string} field - Name of the field holding the encrypted token
 * @returns {Promise<string>} Plain text token
 */
export const decryptStoredToken = async (gmailToken, field) => {
    const { plaintext, rotated, reencryptedToken } = decryptTokenWithRotation(gmailToken[field]);

    if (rotated) {
        gmailToken[field] = reencryptedToken;
        await gmailToken.save();
    }

    return plaintext;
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

