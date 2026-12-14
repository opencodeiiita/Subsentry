import crypto from 'crypto';

/**
 * Token encryption for Gmail OAuth token storage.
 *
 * TOKEN_ENCRYPTION_KEY is mandatory: exactly 64 hex characters (32 bytes).
 * TOKEN_ENCRYPTION_KEY_PREVIOUS is optional and only used to decrypt legacy
 * (unversioned) ciphertext during a zero-downtime key rotation.
 *
 * Ciphertext formats:
 *   v2:<iv>:<authTag>:<encrypted>   current versioned format
 *   <iv>:<authTag>:<encrypted>      legacy format (pre-rotation records)
 */

const ENCRYPTION_ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const AUTH_TAG_LENGTH = 16;
const CURRENT_KEY_ENV = 'TOKEN_ENCRYPTION_KEY';
const PREVIOUS_KEY_ENV = 'TOKEN_ENCRYPTION_KEY_PREVIOUS';
const KEY_HEX_PATTERN = /^[0-9a-fA-F]{64}$/;
const VERSION_PREFIX = 'v2:';

const readKey = (envName, { required = false } = {}) => {
    const raw = process.env[envName];

    if (raw === undefined || raw === null || raw === '') {
        if (required) {
            throw new Error(
                `${envName} is required. Set it to a 64-character hex string ` +
                `(32 bytes). Generate one with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
            );
        }
        return null;
    }

    if (!KEY_HEX_PATTERN.test(raw)) {
        throw new Error(
            `${envName} must be exactly 64 hexadecimal characters (32 bytes); ` +
            `got ${raw.length} characters. Non-hex input is rejected to avoid silent key truncation.`
        );
    }

    return Buffer.from(raw, 'hex');
};

export const getEncryptionKey = () => readKey(CURRENT_KEY_ENV, { required: true });

const getPreviousEncryptionKey = () => readKey(PREVIOUS_KEY_ENV);

/**
 * Fail-fast startup validation. Call once when the server boots.
 * Skipped automatically when running isolated unit tests (NODE_ENV=test).
 */
export const validateTokenEncryptionConfig = () => {
    if (process.env.NODE_ENV === 'test') return;
    getEncryptionKey(); // throws on missing/malformed key
    getPreviousEncryptionKey(); // throws if set but malformed
};

const crypt = (key, iv, authTag, data, decrypt) => {
    const cipher = decrypt
        ? crypto.createDecipheriv(ENCRYPTION_ALGORITHM, key, iv)
        : crypto.createCipheriv(ENCRYPTION_ALGORITHM, key, iv);
    if (decrypt) cipher.setAuthTag(authTag);
    const out = decrypt
        ? cipher.update(data, 'hex', 'utf8') + cipher.final('utf8')
        : cipher.update(data, 'utf8', 'hex') + cipher.final('hex');
    return decrypt ? out : `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${out}`;
};

/**
 * Encrypt a token for secure database storage.
 * Always writes the versioned v2 format.
 */
export const encryptToken = (token) => {
    const iv = crypto.randomBytes(IV_LENGTH);
    const payload = crypt(getEncryptionKey(), iv, null, token, false);
    return `${VERSION_PREFIX}${payload}`;
};

const decryptWithKey = (key, iv, authTag, data) => {
    try {
        return crypt(key, iv, authTag, data, true);
    } catch {
        return null;
    }
};

/**
 * Decrypt a stored token.
 * Versioned (v2:) ciphertext only ever uses the current key.
 * Legacy ciphertext tries the current key first, then the optional
 * TOKEN_ENCRYPTION_KEY_PREVIOUS key so old records keep working during rotation.
 */
export const decryptToken = (encryptedToken) => {
    if (typeof encryptedToken !== 'string' || encryptedToken.length === 0) {
        throw new Error('Invalid encrypted token format');
    }

    const versioned = encryptedToken.startsWith(VERSION_PREFIX);
    const payload = versioned ? encryptedToken.slice(VERSION_PREFIX.length) : encryptedToken;
    const parts = payload.split(':');

    if (parts.length !== 3) {
        throw new Error('Invalid encrypted token format');
    }

    const iv = Buffer.from(parts[0], 'hex');
    const authTag = Buffer.from(parts[1], 'hex');
    const data = parts[2];

    if (iv.length !== IV_LENGTH || authTag.length !== AUTH_TAG_LENGTH || !data) {
        throw new Error('Invalid encrypted token format');
    }

    const currentKey = getEncryptionKey();
    let plain = decryptWithKey(currentKey, iv, authTag, data);

    if (plain === null && !versioned) {
        const previousKey = getPreviousEncryptionKey();
        if (previousKey) plain = decryptWithKey(previousKey, iv, authTag, data);
    }

    if (plain === null) {
        throw new Error('Failed to decrypt token: authentication failed');
    }

    return plain;
};

/**
 * True when the stored ciphertext uses the legacy unversioned format.
 */
export const isLegacyToken = (encryptedToken) =>
    typeof encryptedToken === 'string' && !encryptedToken.startsWith(VERSION_PREFIX);

/**
 * Re-encrypt a stored token into the current versioned format.
 * Used for lazy migration of legacy records on next use.
 */
export const reencryptToken = (encryptedToken) => encryptToken(decryptToken(encryptedToken));
