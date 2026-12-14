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
const CIPHERTEXT_VERSION = 'v2';
const KEY_HEX_PATTERN = /^[0-9a-f]{64}$/i;
const HEX_PATTERN = /^(?:[0-9a-f]{2})*$/i;
const KEY_HELP =
    'Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"';

/**
 * Read a 32-byte AES key from the environment.
 * The value must be exactly 64 hex characters: Buffer.from(..., 'hex') silently
 * drops everything after the first non-hex character, so we check the string first.
 */
const readKey = (name, { required }) => {
    const raw = process.env[name]?.trim();

    if (!raw) {
        if (required) {
            throw new Error(`${name} is not set. ${KEY_HELP}`);
        }
        return null;
    }

    if (!KEY_HEX_PATTERN.test(raw)) {
        throw new Error(`${name} must be exactly 64 hexadecimal characters (32 bytes). ${KEY_HELP}`);
    }

    return Buffer.from(raw, 'hex');
};

/**
 * Get the token encryption keys.
 * TOKEN_ENCRYPTION_KEY is mandatory - there is no fallback key.
 * TOKEN_ENCRYPTION_KEY_PREVIOUS is optional and only used to decrypt tokens
 * written before a key rotation (see docs/SECURITY_KEY_ROTATION.md).
 */
export const getEncryptionKeys = () => {
    const current = readKey('TOKEN_ENCRYPTION_KEY', { required: true });
    const previous = readKey('TOKEN_ENCRYPTION_KEY_PREVIOUS', { required: false });

    return {
        current,
        previous: previous && !previous.equals(current) ? previous : null,
    };
};

/**
 * Fail fast on startup if the encryption keys are missing or malformed.
 * Throws an Error describing the problem.
 */
export const validateEncryptionConfig = () => {
    getEncryptionKeys();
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
 * Encrypt token for secure database storage (always with the current key)
 * Format: v2:<iv>:<authTag>:<ciphertext> (hex)
 * @param {string} token - Plain text token
 */
export const encryptToken = (token) => {
    const { current } = getEncryptionKeys();
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ENCRYPTION_ALGORITHM, current, iv, {
        authTagLength: AUTH_TAG_LENGTH,
    });

    let encrypted = cipher.update(token, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag();

    return `${CIPHERTEXT_VERSION}:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
};

/**
 * Split a stored token into its parts.
 * Accepts the current format (v2:iv:tag:data) and the legacy format (iv:tag:data).
 */
const parseEncryptedToken = (encryptedToken) => {
    if (typeof encryptedToken !== 'string') {
        throw new Error('Invalid encrypted token format');
    }

    const parts = encryptedToken.split(':');
    let version;
    let fields;

    if (parts.length === 4 && parts[0] === CIPHERTEXT_VERSION) {
        version = CIPHERTEXT_VERSION;
        fields = parts.slice(1);
    } else if (parts.length === 3) {
        version = 'legacy';
        fields = parts;
    } else {
        throw new Error('Invalid encrypted token format');
    }

    const [ivHex, authTagHex, encryptedData] = fields;
    if (
        ivHex.length !== IV_LENGTH * 2 ||
        authTagHex.length !== AUTH_TAG_LENGTH * 2 ||
        !HEX_PATTERN.test(ivHex) ||
        !HEX_PATTERN.test(authTagHex) ||
        !HEX_PATTERN.test(encryptedData)
    ) {
        throw new Error('Invalid encrypted token format');
    }

    return {
        version,
        iv: Buffer.from(ivHex, 'hex'),
        authTag: Buffer.from(authTagHex, 'hex'),
        encryptedData,
    };
};

const decryptWithKey = (key, { iv, authTag, encryptedData }) => {
    const decipher = crypto.createDecipheriv(ENCRYPTION_ALGORITHM, key, iv, {
        authTagLength: AUTH_TAG_LENGTH,
    });
    decipher.setAuthTag(authTag);

    let decrypted = decipher.update(encryptedData, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
};

/**
 * Decrypt a stored token, trying the current key first and then the previous key.
 * GCM authentication makes a wrong key fail loudly instead of returning garbage.
 * @param {string} encryptedToken - Encrypted token string
 * @returns {{ plaintext: string, needsReEncryption: boolean }}
 *   needsReEncryption is true when the token used the previous key or the legacy format.
 */
export const decryptTokenWithMetadata = (encryptedToken) => {
    const { current, previous } = getEncryptionKeys();
    const parsed = parseEncryptedToken(encryptedToken);
    const isLegacy = parsed.version !== CIPHERTEXT_VERSION;

    try {
        return { plaintext: decryptWithKey(current, parsed), needsReEncryption: isLegacy };
    } catch {
        // fall through to the previous key
    }

    if (previous) {
        try {
            return { plaintext: decryptWithKey(previous, parsed), needsReEncryption: true };
        } catch {
            // fall through to the error below
        }
    }

    // Message keeps "Unsupported state" so existing callers treat it as an invalid stored token
    throw new Error(
        'Unsupported state or unable to authenticate data: token was not encrypted with the current or previous key'
    );
};

/**
 * Decrypt token from database storage
 * @param {string} encryptedToken - Encrypted token string
 */
export const decryptToken = (encryptedToken) => decryptTokenWithMetadata(encryptedToken).plaintext;

/**
 * Lazily migrate a GmailToken document to the current key and format.
 * Re-encrypts accessToken/refreshToken in place when needed (caller saves).
 * @param {{ accessToken: string, refreshToken: string }} gmailToken
 * @returns {boolean} true if any field was re-encrypted
 */
export const reEncryptStoredTokens = (gmailToken) => {
    let changed = false;

    for (const field of ['accessToken', 'refreshToken']) {
        const { plaintext, needsReEncryption } = decryptTokenWithMetadata(gmailToken[field]);
        if (needsReEncryption) {
            gmailToken[field] = encryptToken(plaintext);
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

