import { createRemoteJWKSet, importSPKI, jwtVerify } from 'jose';

/**
 * Verifies Clerk session tokens and sets req.user = { id: <sub> }.
 *
 * Config (see envExample):
 * - CLERK_ISSUER (required): the Clerk Frontend API URL, checked against `iss`.
 * - CLERK_JWT_KEY (optional): Clerk's PEM public key, for networkless verification.
 *   Without it, keys are fetched from `${CLERK_ISSUER}/.well-known/jwks.json`.
 * - CLERK_AUTHORIZED_PARTIES (optional): comma-separated origins allowed in `azp`.
 *
 * An invalid, expired or forged token leaves req.user unset, so requireAuth returns 401.
 * The x-user-id header is never read.
 */

const CLOCK_TOLERANCE_SECONDS = 5;

let cached = { source: null, key: null };
let warnedMissingConfig = false;

const getVerificationKey = async () => {
  const issuer = process.env.CLERK_ISSUER;
  const pem = process.env.CLERK_JWT_KEY;
  const source = pem ? `pem:${pem}` : `jwks:${issuer}`;

  if (cached.source !== source) {
    // Env files often store the PEM on one line with literal "\n".
    const key = pem
      ? await importSPKI(pem.replace(/\\n/g, '\n'), 'RS256')
      : createRemoteJWKSet(new URL('/.well-known/jwks.json', issuer));
    cached = { source, key };
  }
  return cached.key;
};

const authorizedParties = () =>
  (process.env.CLERK_AUTHORIZED_PARTIES || '')
    .split(',')
    .map((party) => party.trim())
    .filter(Boolean);

/**
 * @param {string} token - Raw JWT from the Authorization header
 * @returns {Promise<string|null>} the verified user id, or null
 */
export const verifySessionToken = async (token) => {
  const issuer = process.env.CLERK_ISSUER;
  if (!issuer) {
    if (!warnedMissingConfig) {
      console.warn('[Auth] CLERK_ISSUER is not set, so every Bearer token is rejected.');
      warnedMissingConfig = true;
    }
    return null;
  }

  try {
    const key = await getVerificationKey();
    const { payload } = await jwtVerify(token, key, {
      issuer,
      algorithms: ['RS256'],
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
    });

    const parties = authorizedParties();
    if (parties.length > 0 && payload.azp && !parties.includes(payload.azp)) {
      return null;
    }

    return typeof payload.sub === 'string' && payload.sub ? payload.sub : null;
  } catch {
    return null;
  }
};

const attachUser = async (req, _res, next) => {
  req.user = undefined;

  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  if (token) {
    const userId = await verifySessionToken(token);
    if (userId) {
      req.user = { id: userId };
    }
  }

  next();
};

export default attachUser;
