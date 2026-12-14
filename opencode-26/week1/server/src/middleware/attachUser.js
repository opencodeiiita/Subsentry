import { createRemoteJWKSet, importSPKI, jwtVerify } from 'jose';

/**
 * Clerk JWT authentication middleware.
 *
 * Verifies Bearer tokens cryptographically (signature, exp, nbf, iss) using
 * either CLERK_JWT_KEY (PEM public key) or a JWKS endpoint derived from
 * CLERK_JWKS_URL / CLERK_ISSUER. The unauthenticated x-user-id header fallback
 * has been removed entirely — identity comes only from a verified token.
 */

const ALGORITHMS = ['RS256'];
const CLOCK_TOLERANCE_SECONDS = 5;

let cachedKeyConfig = null;
let cachedKeyLike = null;

const resolveKeyLike = async () => {
    const jwtKey = process.env.CLERK_JWT_KEY;
    const jwksUrl =
        process.env.CLERK_JWKS_URL ||
        (process.env.CLERK_ISSUER ? `${process.env.CLERK_ISSUER}/.well-known/jwks.json` : null);

    const configKey = jwtKey ? `pem:${jwtKey.length}` : jwksUrl ? `jwks:${jwksUrl}` : 'none';
    if (cachedKeyLike && cachedKeyConfig === configKey) return cachedKeyLike;

    let keyLike = null;
    if (jwtKey) {
        const pem = jwtKey.replace(/\\n/g, '\n');
        keyLike = await importSPKI(pem, 'RS256');
    } else if (jwksUrl) {
        keyLike = createRemoteJWKSet(new URL(jwksUrl));
    }

    cachedKeyConfig = configKey;
    cachedKeyLike = keyLike;
    return keyLike;
};

const authorizedParties = () =>
    (process.env.CLERK_AUTHORIZED_PARTIES || '')
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);

const verifyClerkToken = async (token) => {
    const keyLike = await resolveKeyLike();
    if (!keyLike) {
        throw new Error('Clerk verification is not configured (set CLERK_JWT_KEY or CLERK_ISSUER/CLERK_JWKS_URL)');
    }

    const issuer = process.env.CLERK_ISSUER || undefined;
    const { payload } = await jwtVerify(token, keyLike, {
        algorithms: ALGORITHMS,
        issuer,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
    });

    const parties = authorizedParties();
    if (parties.length > 0) {
        if (typeof payload.azp !== 'string' || !parties.includes(payload.azp)) {
            throw new Error('Token authorized party (azp) is not allowed');
        }
    }

    return payload;
};

const reject = (res) => res.status(401).json({ message: 'Unauthorized' });

const attachUser = async (req, res, next) => {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

    // x-user-id is intentionally never read: it is unauthenticated input.
    req.user = null;

    if (!token) {
        return next();
    }

    try {
        const payload = await verifyClerkToken(token);
        const userId = payload.sub || payload.userId || payload.uid;
        if (!userId || typeof userId !== 'string') {
            return reject(res);
        }
        req.user = { id: userId };
        return next();
    } catch {
        return reject(res);
    }
};

export default attachUser;
