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
const IV_LENGTH = 16;
const AUTH_TAG_LENGTH = 16;
const KEY_BYTE_LENGTH = 32;
const HEX_KEY_REGEX = /^[0-9a-fA-F]{64}$/;
const HEX_STRING_REGEX = /^[0-9a-fA-F]+$/;

// Ciphertext written by this version: v2:<iv>:<authTag>:<cipher>
// Legacy ciphertext (pre-v2):            <iv>:<authTag>:<cipher>
const CIPHERTEXT_VERSION = 'v2';

// A key is exactly 32 bytes written as 64 hex characters. Checking the string
// first matters: Buffer.from(str, 'hex') silently stops at the first non-hex
// character, so "zz..." would otherwise turn into a shorter, weaker key.
const HEX_KEY_PATTERN = /^[0-9a-fA-F]{64}$/;

/**
 * Strictly parse and validate a 32-byte (64-hex-char) encryption key.
 * Rejects missing, wrong-length, or non-hex values instead of silently truncating.
 */
const parseEncryptionKey = (rawValue, envVarName) => {
    if (typeof rawValue !== 'string' || !rawValue.trim()) {
        throw new Error(
            `${envVarName} is required and must be a 64-character hex string (32 bytes). ` +
            `Generate one with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
        );
    }

    const trimmed = rawValue.trim();
    if (!HEX_KEY_REGEX.test(trimmed)) {
        throw new Error(
            `${envVarName} is malformed: expected exactly 64 hexadecimal characters (32 bytes).`
        );
    }

    const keyBuffer = Buffer.from(trimmed, 'hex');
    if (keyBuffer.length !== KEY_BYTE_LENGTH) {
        throw new Error(
            `${envVarName} must decode to exactly ${KEY_BYTE_LENGTH} bytes.`
        );
    }

    return keyBuffer;
};

/**
 * Get mandatory primary encryption key from environment (no insecure fallbacks).
 */
export const getEncryptionKey = () => {
    return parseEncryptionKey(process.env.TOKEN_ENCRYPTION_KEY, 'TOKEN_ENCRYPTION_KEY');
};

/**
 * Get optional previous encryption key used during zero-downtime key rotation.
 */
export const getPreviousEncryptionKey = () => {
    const rawPrevious = process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS;
    if (rawPrevious === undefined || rawPrevious === null || rawPrevious.trim() === '') {
        return null;
    }

    return parseEncryptionKey(rawPrevious, 'TOKEN_ENCRYPTION_KEY_PREVIOUS');
};

/**
 * Validate encryption configuration on server startup (fail fast).
 */
export const validateEncryptionConfig = () => {
    const currentKey = getEncryptionKey();
    const previousKey = getPreviousEncryptionKey();
    return {
        configured: true,
        hasPreviousKey: Boolean(previousKey),
        keyLength: currentKey.length,
    };
};

// Google's client waits forever by default, so one stuck request would hang a scan.
// Kept on an object so tests can shorten it.
export const googleRequests = { timeoutMs: 8000 };

/**
 * Create OAuth2 client instance. Every Google request goes through it, so the timeout covers them all.
 */
export const createOAuth2Client = () => {
    return new google.auth.OAuth2({
        clientId: process.env.GOOGLE_CLIENT_ID,
        clientSecret: process.env.GOOGLE_CLIENT_SECRET,
        redirectUri: process.env.GOOGLE_REDIRECT_URI || 'http://localhost:5000/api/gmail/callback',
        transporterOptions: { timeout: googleRequests.timeoutMs },
    });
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

const parseCiphertextEnvelope = (encryptedToken) => {
    if (typeof encryptedToken !== 'string' || !encryptedToken.trim()) {
        throw new Error('Invalid encrypted token format');
    }

    const parts = encryptedToken.split(':');
    let format;
    let ivHex;
    let authTagHex;
    let encryptedHex;

    if (parts.length === 4 && parts[0] === ENCRYPTION_VERSION) {
        format = ENCRYPTION_VERSION;
        [, ivHex, authTagHex, encryptedHex] = parts;
    } else if (parts.length === 3) {
        format = 'legacy';
        [ivHex, authTagHex, encryptedHex] = parts;
    } else {
        throw new Error('Invalid encrypted token format');
    }

    if (
        !HEX_STRING_REGEX.test(ivHex) ||
        ivHex.length !== IV_LENGTH * 2 ||
        !HEX_STRING_REGEX.test(authTagHex) ||
        authTagHex.length !== AUTH_TAG_LENGTH * 2 ||
        (encryptedHex.length > 0 && (!HEX_STRING_REGEX.test(encryptedHex) || encryptedHex.length % 2 !== 0))
    ) {
        throw new Error('Invalid encrypted token format');
    }

    return {
        format,
        iv: Buffer.from(ivHex, 'hex'),
        authTag: Buffer.from(authTagHex, 'hex'),
        encryptedHex,
    };
};

const decryptWithKey = (envelope, key) => {
    const decipher = crypto.createDecipheriv(ENCRYPTION_ALGORITHM, key, envelope.iv);
    decipher.setAuthTag(envelope.authTag);
    let decrypted = decipher.update(envelope.encryptedHex, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
};

/**
 * Encrypt token for secure database storage using versioned AES-256-GCM envelope.
 * Format: v2:<ivHex>:<authTagHex>:<ciphertextHex>
 * @param {string} token - Plain text token
 */
export const encryptToken = (token) => {
    if (typeof token !== 'string') {
        throw new Error('Token to encrypt must be a string');
    }

    const key = getEncryptionKey();
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ENCRYPTION_ALGORITHM, key, iv, {
        authTagLength: AUTH_TAG_LENGTH,
    });

    let encrypted = cipher.update(token, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag();

    return `${ENCRYPTION_VERSION}:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
};

/**
 * Decrypt token and return rotation metadata so callers can lazily re-encrypt
 * legacy or previous-key records under the current TOKEN_ENCRYPTION_KEY.
 * @param {string} encryptedToken - Encrypted token string (v2 or legacy format)
 */
export const decryptTokenWithMeta = (encryptedToken) => {
    const envelope = parseCiphertextEnvelope(encryptedToken);
    const currentKey = getEncryptionKey();

    try {
        const plaintext = decryptWithKey(envelope, currentKey);
        return {
            plaintext,
            keyUsed: 'current',
            format: envelope.format,
            needsReencrypt: envelope.format !== ENCRYPTION_VERSION,
        };
    } catch (currentError) {
        const previousKey = getPreviousEncryptionKey();
        if (!previousKey) {
            throw new Error(`Failed to decrypt token: ${currentError.message}`);
        }

        try {
            const plaintext = decryptWithKey(envelope, previousKey);
            return {
                plaintext,
                keyUsed: 'previous',
                format: envelope.format,
                needsReencrypt: true,
            };
        } catch (previousError) {
            throw new Error(`Failed to decrypt token with current or previous key: ${previousError.message}`);
        }
    }
};

/**
 * Decrypt token from database storage (supports current key, previous key, and legacy format).
 * @param {string} encryptedToken - Encrypted token string
 */
export const decryptToken = (encryptedToken) => {
    return decryptTokenWithMeta(encryptedToken).plaintext;
};

/**
 * Decrypt a stored token and re-encrypt it with the current key in v2 format if needed.
 * @param {string} encryptedToken - Stored ciphertext
 * @returns {{ plaintext: string, encryptedToken: string, rotated: boolean }}
 */
export const reencryptIfNeeded = (encryptedToken) => {
    const { plaintext, needsReencrypt } = decryptTokenWithMeta(encryptedToken);
    if (!needsReencrypt) {
        return { plaintext, encryptedToken, rotated: false };
    }

    return {
        plaintext,
        encryptedToken: encryptToken(plaintext),
        rotated: true,
    };
};

/**
 * Generate secure state for CSRF protection
 */
export const generateState = () => {
    return crypto.randomBytes(32).toString('hex');
};

// The fetcher does its own retries. Without this the client would retry each of those attempts again.
const NO_CLIENT_RETRY = { retry: false };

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
        maxResults: Math.min(maxResults, 500), // Gmail's own maximum
    };

    if (pageToken) {
        params.pageToken = pageToken;
    }

    const { data } = await gmail.users.messages.list(params, { retry: false });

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
    }, { retry: false });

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

