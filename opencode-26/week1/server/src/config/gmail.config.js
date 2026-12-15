
import { google } from 'googleapis';
import crypto from 'crypto';

/**
 * Gmail OAuth Configuration
 * Enforces read-only scope for user security
 */

// STRICTLY read-only scope
const GMAIL_SCOPES = [
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/userinfo.email',
];

// Encryption settings
const ENCRYPTION_ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const AUTH_TAG_LENGTH = 16;

/**
 * Get and validate encryption key.
 * Keys must contain exactly 64 hexadecimal characters (32 bytes).
 */
const getEncryptionKey = (envName = 'TOKEN_ENCRYPTION_KEY') => {
    const value = process.env[envName];

    if (!value || !/^[0-9a-fA-F]{64}$/.test(value)) {
        throw new Error(
            `${envName} must be set to exactly 64 hexadecimal characters (32 bytes).`
        );
    }

    return Buffer.from(value, 'hex');
};

/**
 * Validate encryption configuration at server startup.
 */
export const validateEncryptionKey = () => {
    getEncryptionKey();

    if (process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS) {
        getEncryptionKey('TOKEN_ENCRYPTION_KEY_PREVIOUS');
    }
};

/**
 * Create OAuth2 client instance.
 */
export const createOAuth2Client = () => {
    return new google.auth.OAuth2(
        process.env.GOOGLE_CLIENT_ID,
        process.env.GOOGLE_CLIENT_SECRET,
        process.env.GOOGLE_REDIRECT_URI ||
            'http://localhost:5000/api/gmail/callback'
    );
};

/**
 * Generate OAuth authorization URL.
 */
export const generateAuthUrl = (state) => {
    const oauth2Client = createOAuth2Client();

    return oauth2Client.generateAuthUrl({
        access_type: 'offline',
        scope: GMAIL_SCOPES,
        state,
        prompt: 'consent',
    });
};

/**
 * Exchange authorization code for tokens.
 */
export const exchangeCodeForTokens = async (code) => {
    const oauth2Client = createOAuth2Client();
    const { tokens } = await oauth2Client.getToken(code);
    return tokens;
};

/**
 * Get user email from Gmail API profile.
 */
export const getUserEmail = async (accessToken) => {
    const oauth2Client = createOAuth2Client();
    oauth2Client.setCredentials({ access_token: accessToken });

    const gmail = google.gmail({
        version: 'v1',
        auth: oauth2Client,
    });

    const { data } = await gmail.users.getProfile({
        userId: 'me',
    });

    return data.emailAddress;
};

/**
 * Encrypt token using AES-256-GCM.
 * New tokens use the versioned v2 format.
 */
export const encryptToken = (token) => {
    const key = getEncryptionKey();
    const iv = crypto.randomBytes(IV_LENGTH);

    const cipher = crypto.createCipheriv(
        ENCRYPTION_ALGORITHM,
        key,
        iv
    );

    let encrypted = cipher.update(token, 'utf8', 'hex');
    encrypted += cipher.final('hex');

    const authTag = cipher.getAuthTag();

    return `v2:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
};

/**
 * Decrypt token and report whether re-encryption is required.
 * Supports both versioned and legacy unversioned ciphertext.
 */
export const decryptTokenWithMetadata = (encryptedToken) => {
    if (typeof encryptedToken !== 'string') {
        throw new Error('Invalid encrypted token format');
    }

    const parts = encryptedToken.split(':');
    const isVersioned = parts[0] === 'v2';
    const dataParts = isVersioned ? parts.slice(1) : parts;

    if (
        dataParts.length !== 3 ||
        !/^[0-9a-fA-F]{32}$/.test(dataParts[0]) ||
        !/^[0-9a-fA-F]{32}$/.test(dataParts[1]) ||
        !/^(?:[0-9a-fA-F]{2})*$/.test(dataParts[2])
    ) {
        throw new Error('Invalid encrypted token format');
    }

    const [ivHex, authTagHex, encryptedData] = dataParts;

    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');

    const keys = [
        {
            key: getEncryptionKey(),
            isPreviousKey: false,
        },
    ];

    if (process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS) {
        keys.push({
            key: getEncryptionKey('TOKEN_ENCRYPTION_KEY_PREVIOUS'),
            isPreviousKey: true,
        });
    }

    let lastError;

    for (const entry of keys) {
        try {
            const decipher = crypto.createDecipheriv(
                ENCRYPTION_ALGORITHM,
                entry.key,
                iv
            );

            decipher.setAuthTag(authTag);

            let decrypted = decipher.update(
                encryptedData,
                'hex',
                'utf8'
            );

            decrypted += decipher.final('utf8');

            return {
                token: decrypted,
                needsReEncryption:
                    entry.isPreviousKey || !isVersioned,
            };
        } catch (error) {
            lastError = error;
        }
    }

    throw lastError;
};

/**
 * Backward-compatible decryption function.
 */
export const decryptToken = (encryptedToken) => {
    return decryptTokenWithMetadata(encryptedToken).token;
};

/**
 * Refresh access token using stored refresh token.
 */
export const refreshAccessToken = async (refreshToken) => {
    const oauth2Client = createOAuth2Client();
    const decryptedRefreshToken = decryptToken(refreshToken);

    oauth2Client.setCredentials({
        refresh_token: decryptedRefreshToken,
    });

    const { credentials } = await oauth2Client.refreshAccessToken();

    return credentials;
};

/**
 * Generate secure state for CSRF protection.
 */
export const generateState = () => {
    return crypto.randomBytes(32).toString('hex');
};

/**
 * Search emails using Gmail API.
 */
export const searchEmails = async (
    accessToken,
    query,
    maxResults = 20,
    pageToken = null
) => {
    const oauth2Client = createOAuth2Client();

    oauth2Client.setCredentials({
        access_token: accessToken,
    });

    const gmail = google.gmail({
        version: 'v1',
        auth: oauth2Client,
    });

    const params = {
        userId: 'me',
        q: query,
        maxResults: Math.min(maxResults, 100),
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
 * Get email metadata.
 */
export const getEmailMetadata = async (accessToken, messageId) => {
    const oauth2Client = createOAuth2Client();

    oauth2Client.setCredentials({
        access_token: accessToken,
    });

    const gmail = google.gmail({
        version: 'v1',
        auth: oauth2Client,
    });

    const { data } = await gmail.users.messages.get({
        userId: 'me',
        id: messageId,
        format: 'metadata',
        metadataHeaders: ['Subject', 'From', 'Date'],
    });

    const headers = data.payload?.headers || [];

    const getHeader = (name) =>
        headers.find((header) => header.name === name)?.value || '';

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
