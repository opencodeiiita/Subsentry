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

const KEY_HEX_PATTERN = /^[0-9a-fA-F]{64}$/;
const CIPHERTEXT_VERSION = 'v2';

/**
 * Read a 32-byte AES key from an environment variable.
 * The value must be exactly 64 hex characters: no fallback, no truncation.
 * @param {string} envName - Environment variable holding the key
 * @param {boolean} required - Throw when the variable is unset
 * @returns {Buffer|null}
 */
const readKey = (envName, required) => {
    const raw = process.env[envName];
    if (!raw) {
        if (required) {
            throw new Error(`${envName} is not set. Generate one with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`);
        }
        return null;
    }
    // Buffer.from(..., 'hex') silently drops bad characters, so check the text first.
    if (!KEY_HEX_PATTERN.test(raw)) {
        throw new Error(`${envName} must be exactly 64 hex characters (32 bytes).`);
    }
    return Buffer.from(raw, 'hex');
};

const getEncryptionKey = () => readKey('TOKEN_ENCRYPTION_KEY', true);
const getPreviousEncryptionKey = () => readKey('TOKEN_ENCRYPTION_KEY_PREVIOUS', false);

/**
 * Check the token encryption settings once at startup so a bad key
 * stops the server instead of failing on the first Gmail request.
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
 * @returns {string} v2:iv:authTag:encryptedData
 */
export const encryptToken = (token) => {
    const key = getEncryptionKey();
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ENCRYPTION_ALGORITHM, key, iv);

    let encrypted = cipher.update(token, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag();

    return `${CIPHERTEXT_VERSION}:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
};

/**
 * Split a stored token into its parts. Accepts the current
 * v2:iv:tag:data format and the legacy iv:tag:data format.
 */
const parseEncryptedToken = (encryptedToken) => {
    const parts = String(encryptedToken).split(':');
    if (parts.length === 4 && parts[0] === CIPHERTEXT_VERSION) {
        return { legacy: false, iv: parts[1], authTag: parts[2], data: parts[3] };
    }
    if (parts.length === 3) {
        return { legacy: true, iv: parts[0], authTag: parts[1], data: parts[2] };
    }
    throw new Error('Invalid encrypted token format');
};

const decryptWithKey = (key, { iv, authTag, data }) => {
    const decipher = crypto.createDecipheriv(ENCRYPTION_ALGORITHM, key, Buffer.from(iv, 'hex'));
    decipher.setAuthTag(Buffer.from(authTag, 'hex'));
    let decrypted = decipher.update(data, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
};

/**
 * Decrypt a stored token, trying the current key first and then
 * TOKEN_ENCRYPTION_KEY_PREVIOUS during a rotation.
 * @param {string} encryptedToken - Encrypted token string
 * @returns {{ token: string, stale: boolean }} stale is true when the
 *   token should be re-encrypted with the current key
 */
export const decryptTokenWithStatus = (encryptedToken) => {
    const parsed = parseEncryptedToken(encryptedToken);
    try {
        const token = decryptWithKey(getEncryptionKey(), parsed);
        return { token, stale: parsed.legacy };
    } catch (currentKeyError) {
        const previous = getPreviousEncryptionKey();
        if (!previous) throw currentKeyError;
        const token = decryptWithKey(previous, parsed);
        return { token, stale: true };
    }
};

/**
 * Decrypt token from database storage
 * @param {string} encryptedToken - Encrypted token string
 */
export const decryptToken = (encryptedToken) => decryptTokenWithStatus(encryptedToken).token;

/**
 * Return a fresh ciphertext under the current key when the stored one is
 * legacy or was encrypted with the previous key; otherwise null.
 * @param {string} encryptedToken - Encrypted token string
 */
export const reEncryptIfStale = (encryptedToken) => {
    const { token, stale } = decryptTokenWithStatus(encryptedToken);
    return stale ? encryptToken(token) : null;
};

/**
 * Move a stored GmailToken's access and refresh tokens to the current key
 * when either is legacy or still encrypted with the previous key.
 * Mutates the document but does not save it.
 * @param {{ accessToken: string, refreshToken: string }} gmailToken
 * @returns {boolean} true when the document changed and should be saved
 */
export const rotateStoredTokens = (gmailToken) => {
    const freshAccess = reEncryptIfStale(gmailToken.accessToken);
    const freshRefresh = reEncryptIfStale(gmailToken.refreshToken);
    if (freshAccess) gmailToken.accessToken = freshAccess;
    if (freshRefresh) gmailToken.refreshToken = freshRefresh;
    return Boolean(freshAccess || freshRefresh);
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

