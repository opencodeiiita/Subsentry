import { createRemoteJWKSet, importSPKI, jwtVerify } from 'jose';

const CLOCK_TOLERANCE_SECONDS = 5;

let cachedPemKey = null;
let cachedPemRaw = null;
let cachedJwksUrl = null;
let cachedJwks = null;

const normalizePem = (raw) => raw.replace(/\\n/g, '\n').trim();

const getVerificationKeyOrSet = async () => {
  const rawJwtKey = process.env.CLERK_JWT_KEY;
  if (rawJwtKey && rawJwtKey.trim()) {
    const normalized = normalizePem(rawJwtKey);
    if (cachedPemKey && cachedPemRaw === normalized) {
      return cachedPemKey;
    }
    cachedPemKey = await importSPKI(normalized, 'RS256');
    cachedPemRaw = normalized;
    return cachedPemKey;
  }

  const jwksUrl =
    process.env.CLERK_JWKS_URL?.trim() ||
    (process.env.CLERK_ISSUER?.trim()
      ? `${process.env.CLERK_ISSUER.trim().replace(/\/+$/, '')}/.well-known/jwks.json`
      : '');

  if (jwksUrl) {
    if (cachedJwks && cachedJwksUrl === jwksUrl) {
      return cachedJwks;
    }
    cachedJwks = createRemoteJWKSet(new URL(jwksUrl));
    cachedJwksUrl = jwksUrl;
    return cachedJwks;
  }

  throw new Error(
    'Clerk JWT verification is not configured (set CLERK_JWT_KEY or CLERK_JWKS_URL / CLERK_ISSUER)'
  );
};

export const verifyClerkToken = async (token) => {
  const keyOrSet = await getVerificationKeyOrSet();
  const options = {
    clockTolerance: CLOCK_TOLERANCE_SECONDS,
  };

  if (process.env.CLERK_ISSUER?.trim()) {
    options.issuer = process.env.CLERK_ISSUER.trim();
  }

  const { payload } = await jwtVerify(token, keyOrSet, options);

  const authorizedParties = process.env.CLERK_AUTHORIZED_PARTIES
    ? process.env.CLERK_AUTHORIZED_PARTIES.split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  if (authorizedParties.length > 0) {
    if (!payload.azp || !authorizedParties.includes(String(payload.azp))) {
      throw new Error('Unauthorized JWT azp claim');
    }
  }

  if (!payload.sub || typeof payload.sub !== 'string') {
    throw new Error('JWT missing valid sub claim');
  }

  return payload;
};

/**
 * Cryptographically verifies Clerk Bearer JWTs and populates req.user.
 * Completely ignores unauthenticated headers such as x-user-id.
 * Public routes (e.g. GET /, GET /api/gmail/callback) continue when no Bearer token is present;
 * protected routes enforce authentication via requireAuth.
 */
const attachUser = async (req, _res, next) => {
  req.user = undefined;
  req.authError = undefined;

  const authHeader = req.headers.authorization;
  if (!authHeader || typeof authHeader !== 'string') {
    return next();
  }

  if (!authHeader.startsWith('Bearer ')) {
    req.authError = 'Invalid Authorization header format';
    return next();
  }

  const token = authHeader.slice(7).trim();
  if (!token) {
    req.authError = 'Missing Bearer token';
    return next();
  }

  try {
    const payload = await verifyClerkToken(token);
    req.user = {
      id: payload.sub,
      sessionId: typeof payload.sid === 'string' ? payload.sid : undefined,
    };
  } catch (err) {
    req.user = undefined;
    req.authError =
      err?.code === 'ERR_JWT_EXPIRED'
        ? 'Token expired'
        : 'Invalid or unverifiable authentication token';
  }

  return next();
};

export default attachUser;
