import { verifyToken } from '@clerk/backend';
import { verifyJwt } from '@clerk/backend/jwt';

const AUTH_CHECKED = Symbol('clerkAuthChecked');
const CLOCK_SKEW_MS = 5000;

const parseAuthorizedParties = (raw) => {
  if (!raw) return undefined;
  const list = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return list.length > 0 ? list : undefined;
};

/**
 * Cryptographically verifies Clerk Bearer JWTs and populates req.user.
 * Ignores x-user-id headers and fails closed on missing keys or invalid tokens.
 */
const attachUser = async (req, _res, next) => {
  if (req[AUTH_CHECKED]) {
    return next();
  }
  req[AUTH_CHECKED] = true;
  req.user = undefined;

  const authHeader = typeof req.headers.authorization === 'string'
    ? req.headers.authorization.trim()
    : '';

  if (!authHeader) {
    return next();
  }

  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  if (!token) {
    req.authError = 'Invalid authorization header';
    return next();
  }

  const rawJwtKey = process.env.CLERK_JWT_KEY;
  const jwtKey = rawJwtKey ? rawJwtKey.replace(/\\n/g, '\n') : undefined;
  const secretKey = process.env.CLERK_SECRET_KEY || undefined;

  if (!jwtKey && !secretKey) {
    req.authError = 'Authentication verifier is not configured';
    return next();
  }

  try {
    const commonOptions = { clockSkewInMs: CLOCK_SKEW_MS };
    const authorizedParties = parseAuthorizedParties(process.env.CLERK_AUTHORIZED_PARTIES);
    if (authorizedParties) {
      commonOptions.authorizedParties = authorizedParties;
    }
    if (process.env.CLERK_JWT_ISSUER) {
      commonOptions.issuer = process.env.CLERK_JWT_ISSUER;
    }

    const payload = jwtKey
      ? await verifyJwt(token, { ...commonOptions, key: jwtKey })
      : await verifyToken(token, { ...commonOptions, secretKey });

    if (typeof payload?.sub === 'string' && payload.sub.length > 0) {
      req.user = { id: payload.sub };
    } else {
      req.authError = 'Token missing subject claim';
    }
  } catch {
    req.user = undefined;
    req.authError = 'Invalid or expired token';
  }

  return next();
};

export default attachUser;
