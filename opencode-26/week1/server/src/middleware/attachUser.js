import { createRemoteJWKSet, errors, importSPKI, jwtVerify } from 'jose';

/**
 * Clerk session token verification.
 *
 * Every Bearer token is verified cryptographically (signature, exp, nbf, iss and,
 * when configured, azp) before a user is attached to the request. There is no
 * fallback identity: the `x-user-id` header and unverified tokens are ignored.
 *
 * Key source (first one that is set wins):
 *   1. CLERK_JWT_KEY    - PEM public key from the Clerk dashboard (networkless)
 *   2. CLERK_SECRET_KEY - fetches the instance JWKS from the Clerk Backend API
 */

const CLERK_JWKS_URL = 'https://api.clerk.com/v1/jwks';
const DEFAULT_CLOCK_SKEW_SECONDS = 5;
const MAX_CLOCK_SKEW_SECONDS = 10;

let cachedConfig = null;

const parseClockSkew = (value) => {
  const seconds = Number.parseInt(value ?? '', 10);
  if (Number.isNaN(seconds) || seconds < 0) return DEFAULT_CLOCK_SKEW_SECONDS;
  return Math.min(seconds, MAX_CLOCK_SKEW_SECONDS);
};

const parseAuthorizedParties = (value) =>
  (value || '')
    .split(',')
    .map((party) => party.trim())
    .filter(Boolean);

const loadConfig = () => {
  if (cachedConfig) return cachedConfig;

  const jwtKey = process.env.CLERK_JWT_KEY?.trim();
  const secretKey = process.env.CLERK_SECRET_KEY?.trim();
  const issuer = process.env.CLERK_ISSUER?.trim().replace(/\/+$/, '');

  let keyPromise = null;
  if (jwtKey) {
    // .env files often store the PEM on one line with literal "\n"
    keyPromise = importSPKI(jwtKey.replace(/\\n/g, '\n'), 'RS256');
  } else if (secretKey) {
    keyPromise = Promise.resolve(
      createRemoteJWKSet(new URL(CLERK_JWKS_URL), {
        headers: { Authorization: `Bearer ${secretKey}` },
      })
    );
  }

  const problems = [];
  if (!keyPromise) problems.push('CLERK_JWT_KEY or CLERK_SECRET_KEY');
  if (!issuer) problems.push('CLERK_ISSUER');
  if (problems.length) {
    console.error(
      `[auth] Missing ${problems.join(' and ')}. All Bearer tokens will be rejected until this is configured.`
    );
  }

  cachedConfig = {
    keyPromise,
    issuer,
    authorizedParties: parseAuthorizedParties(process.env.CLERK_AUTHORIZED_PARTIES),
    clockTolerance: parseClockSkew(process.env.CLERK_CLOCK_SKEW_SECONDS),
  };
  return cachedConfig;
};

/** Only for tests: forget the cached env config so new values are read. */
export const resetAuthConfig = () => {
  cachedConfig = null;
};

class AuthError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * Verify a Clerk session token and return the Clerk user id (`sub`).
 * Throws AuthError with a stable `code` on any failure.
 */
export const verifyClerkToken = async (token) => {
  const config = loadConfig();
  if (!config.keyPromise || !config.issuer) {
    throw new AuthError('auth_not_configured', 'Authentication is not configured on the server');
  }

  let payload;
  try {
    const key = await config.keyPromise;
    ({ payload } = await jwtVerify(token, key, {
      algorithms: ['RS256'],
      issuer: config.issuer,
      clockTolerance: config.clockTolerance,
      requiredClaims: ['exp', 'sub'],
    }));
  } catch (error) {
    if (error instanceof errors.JWTExpired) {
      throw new AuthError('token_expired', 'Token has expired');
    }
    throw new AuthError('invalid_token', 'Token is invalid');
  }

  if (config.authorizedParties.length && !config.authorizedParties.includes(payload.azp)) {
    throw new AuthError('invalid_token', 'Token was issued for an unauthorized party');
  }

  if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
    throw new AuthError('invalid_token', 'Token has no subject');
  }

  return payload.sub;
};

/**
 * Attaches `req.user = { id }` only when a valid Bearer token is present.
 * Invalid tokens leave `req.user` unset and record the reason in `req.authError`,
 * so `requireAuth` can answer with a 401. Public routes keep working.
 */
const attachUser = async (req, _res, next) => {
  req.user = undefined;
  req.authError = undefined;

  const authHeader = req.headers.authorization;
  if (!authHeader) {
    return next();
  }

  const match = /^Bearer\s+(\S+)\s*$/i.exec(authHeader);
  if (!match) {
    req.authError = 'invalid_token';
    return next();
  }

  try {
    const userId = await verifyClerkToken(match[1]);
    req.user = { id: userId };
  } catch (error) {
    req.authError = error.code || 'invalid_token';
  }

  return next();
};

export default attachUser;
