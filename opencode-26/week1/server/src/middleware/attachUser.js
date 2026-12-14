import { createRemoteJWKSet, errors as joseErrors, importSPKI, jwtVerify } from 'jose';

/**
 * attachUser
 *
 * Verifies a Clerk session JWT from `Authorization: Bearer <token>` and sets
 * `req.user = { id }` only when the token is cryptographically valid.
 *
 * - Signature is checked against Clerk's public key (CLERK_JWT_KEY, networkless)
 *   or Clerk's JWKS (fetched with CLERK_SECRET_KEY, cached by jose).
 * - `exp` / `nbf` are enforced with a small clock-skew tolerance.
 * - `iss` must match CLERK_ISSUER when set, and must always be an https URL.
 * - `azp` must be one of CLERK_AUTHORIZED_PARTIES when set.
 *
 * The `x-user-id` header is never trusted, and the raw token is never used as an id.
 * A missing, malformed or invalid token never authenticates: `req.user` stays unset
 * and the reason is kept on `req.authError`. Public routes (`GET /`, the Gmail OAuth
 * callback) keep working; protected routes are rejected by `requireAuth` with 401.
 */

const CLOCK_SKEW_SECONDS = 5;
const CLERK_JWKS_URL = 'https://api.clerk.com/v1/jwks';

let cachedKeySource = null;
let cachedKeySourceConfig = null;

const getKeySource = async () => {
  const { CLERK_JWT_KEY, CLERK_SECRET_KEY } = process.env;
  const config = `${CLERK_JWT_KEY || ''}|${CLERK_SECRET_KEY || ''}`;

  if (cachedKeySource && cachedKeySourceConfig === config) {
    return cachedKeySource;
  }

  if (CLERK_JWT_KEY) {
    // Clerk dashboard > API keys > "JWT public key" (PEM). Verifies without network calls.
    const pem = CLERK_JWT_KEY.replace(/\\n/g, '\n');
    cachedKeySource = await importSPKI(pem, 'RS256');
  } else if (CLERK_SECRET_KEY) {
    cachedKeySource = createRemoteJWKSet(new URL(CLERK_JWKS_URL), {
      headers: { Authorization: `Bearer ${CLERK_SECRET_KEY}` },
    });
  } else {
    throw new Error('Clerk verification key is not configured (set CLERK_JWT_KEY or CLERK_SECRET_KEY)');
  }

  cachedKeySourceConfig = config;
  return cachedKeySource;
};

const authorizedParties = () =>
  (process.env.CLERK_AUTHORIZED_PARTIES || '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

/**
 * Verify a Clerk session token.
 * @param {string} token
 * @returns {Promise<string>} the Clerk user id (`sub`)
 * @throws if the token is invalid in any way
 */
export const verifyClerkToken = async (token) => {
  const key = await getKeySource();
  const issuer = process.env.CLERK_ISSUER?.trim() || undefined;

  const { payload } = await jwtVerify(token, key, {
    algorithms: ['RS256'],
    clockTolerance: CLOCK_SKEW_SECONDS,
    ...(issuer ? { issuer } : {}),
  });

  if (typeof payload.iss !== 'string' || !payload.iss.startsWith('https://')) {
    throw new Error('Token issuer is missing or invalid');
  }

  const parties = authorizedParties();
  if (parties.length && !parties.includes(payload.azp)) {
    throw new Error('Token was issued for an unauthorized party');
  }

  if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
    throw new Error('Token has no subject');
  }

  return payload.sub;
};

const attachUser = async (req, _res, next) => {
  // Never trust a client-supplied identity header.
  delete req.user;

  const authHeader = req.headers.authorization;
  if (!authHeader) {
    return next();
  }

  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!match) {
    req.authError = 'Malformed Authorization header';
    return next();
  }

  try {
    const userId = await verifyClerkToken(match[1]);
    req.user = { id: userId };
  } catch (error) {
    req.authError =
      error instanceof joseErrors.JWTExpired ? 'Session token has expired' : 'Invalid session token';
  }
  return next();
};

export default attachUser;
