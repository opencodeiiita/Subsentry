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

// Ciphertext written by this version: v2:<iv>:<authTag>:<cipher>
// Legacy ciphertext (pre-v2):            <iv>:<authTag>:<cipher>
const CIPHERTEXT_VERSION = 'v2';

// A key is exactly 32 bytes written as 64 hex characters. Checking the string
// first matters: Buffer.from(str, 'hex') silently stops at the first non-hex
// character, so "zz..." would otherwise turn into a shorter, weaker key.
const HEX_KEY_PATTERN = /^[0-9a-fA-F]{64}$/;

/**
 * Parse and validate a hex-encoded 32-byte key from an env variable.
 * @param {string} name - env variable name (used in error messages)
 * @param {{ required: boolean }} options
 * @returns {Buffer|null}
 */
const readKey = (name, { required }) => {
    const raw = process.env[name];

    if (raw === undefined || raw.trim() === '') {
        if (required) {
            throw new Error(
                `${name} is not set. Generate one with: ` +
                `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
            );
        }
        return null;
    }

    const value = raw.trim();
    if (!HEX_KEY_PATTERN.test(value)) {
        throw new Error(`${name} must be exactly 64 hexadecimal characters (32 bytes).`);
    }

    return Buffer.from(value, 'hex');
};

/**
 * Current key used for every new encryption. Required: there is no fallback.
 */
const getEncryptionKey = () => readKey('TOKEN_ENCRYPTION_KEY', { required: true });

/**
 * Optional previous key, only used to decrypt tokens written before a rotation.
 */
const getPreviousEncryptionKey = () => readKey('TOKEN_ENCRYPTION_KEY_PREVIOUS', { required: false });

/**
 * Validate encryption configuration. Call once at startup so a missing or
 * malformed key stops the server instead of failing on the first Gmail request.
 * @throws {Error} if TOKEN_ENCRYPTION_KEY or TOKEN_ENCRYPTION_KEY_PREVIOUS is invalid
 */
export const validateEncryptionConfig = () => {
    const current = getEncryptionKey();
    const previous = getPreviousEncryptionKey();

    if (previous && previous.equals(current)) {
        throw new Error('TOKEN_ENCRYPTION_KEY_PREVIOUS must differ from TOKEN_ENCRYPTION_KEY.');
    }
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
    const cipher = crypto.createCipheriv(ENCRYPTION_ALGORITHM, key, iv, {
        authTagLength: AUTH_TAG_LENGTH,
    });

    let encrypted = cipher.update(token, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag();

    // Format: v2:iv:authTag:encryptedData
    return `${CIPHERTEXT_VERSION}:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
};

/**
 * Split a stored token into its parts, accepting both v2 and legacy formats.
 */
const parseEncryptedToken = (encryptedToken) => {
    if (typeof encryptedToken !== 'string') {
        throw new Error('Invalid encrypted token format');
    }

    const parts = encryptedToken.split(':');
    if (parts.length === 4 && parts[0] === CIPHERTEXT_VERSION) {
        return { version: CIPHERTEXT_VERSION, ivHex: parts[1], tagHex: parts[2], dataHex: parts[3] };
    }
    if (parts.length === 3) {
        return { version: 'legacy', ivHex: parts[0], tagHex: parts[1], dataHex: parts[2] };
    }

    throw new Error('Invalid encrypted token format');
};

const decryptWithKey = (key, { ivHex, tagHex, dataHex }) => {
    const decipher = crypto.createDecipheriv(ENCRYPTION_ALGORITHM, key, Buffer.from(ivHex, 'hex'), {
        authTagLength: AUTH_TAG_LENGTH,
    });
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));

    let decrypted = decipher.update(dataHex, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
};

/**
 * Decrypt a stored token and report whether it should be re-encrypted.
 * Tries the current key first, then TOKEN_ENCRYPTION_KEY_PREVIOUS if set.
 * @param {string} encryptedToken
 * @returns {{ value: string, needsReEncryption: boolean }}
 */
export const decryptTokenWithMeta = (encryptedToken) => {
    const parsed = parseEncryptedToken(encryptedToken);
    const keys = [getEncryptionKey(), getPreviousEncryptionKey()].filter(Boolean);

    let lastError;
    for (let i = 0; i < keys.length; i += 1) {
        try {
            const value = decryptWithKey(keys[i], parsed);
            const usedPreviousKey = i > 0;
            return {
                value,
                needsReEncryption: usedPreviousKey || parsed.version !== CIPHERTEXT_VERSION,
            };
        } catch (error) {
            // GCM auth failure with this key: try the next one.
            lastError = error;
        }
    }

    throw lastError;
};

/**
 * Decrypt token from database storage
 * @param {string} encryptedToken - Encrypted token string (v2 or legacy format)
 */
export const decryptToken = (encryptedToken) => decryptTokenWithMeta(encryptedToken).value;

/**
 * Lazily move a stored GmailToken onto the current key and v2 format.
 * Mutates the document; the caller decides when to save it.
 * @returns {boolean} true if anything was re-encrypted
 */
export const reEncryptStoredTokens = (gmailToken) => {
    let changed = false;

    for (const field of ['accessToken', 'refreshToken']) {
        const stored = gmailToken[field];
        if (!stored) continue;

        const { value, needsReEncryption } = decryptTokenWithMeta(stored);
        if (needsReEncryption) {
            gmailToken[field] = encryptToken(value);
            changed = true;
        }
    }

    return changed;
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

