import { verifyToken } from '@clerk/backend';

const DEFAULT_CLOCK_SKEW_MS = 5000;

function normalizePem(rawKey) {
  if (!rawKey) return undefined;
  return rawKey.replace(/\\n/g, '\n').trim() || undefined;
}

function parseCsvEnv(rawValue) {
  if (!rawValue) return undefined;
  const items = rawValue
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function resolveClockSkewMs() {
  const parsed = Number(process.env.CLERK_CLOCK_SKEW_MS);
  if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 30000) {
    return parsed;
  }
  return DEFAULT_CLOCK_SKEW_MS;
}

function extractBearerToken(authHeader) {
  if (typeof authHeader !== 'string') return { present: false, token: null };
  const trimmed = authHeader.trim();
  if (!trimmed) return { present: false, token: null };
  const match = /^Bearer\s+(\S+)$/i.exec(trimmed);
  if (!match) return { present: true, token: null };
  return { present: true, token: match[1] };
}

/**
 * Cryptographically verifies Clerk Bearer JWTs and attaches `req.user`.
 * Unauthenticated `x-user-id` headers and raw token fallbacks are never trusted.
 */
const attachUser = async (req, _res, next) => {
  req.user = undefined;
  req.authError = undefined;

  const { present, token } = extractBearerToken(req.headers.authorization);
  if (!present) {
    return next();
  }

  if (!token) {
    req.authError = { code: 'invalid_authorization_header', message: 'Invalid Authorization header format' };
    return next();
  }

  const jwtKey = normalizePem(process.env.CLERK_JWT_KEY);
  const secretKey = process.env.CLERK_SECRET_KEY?.trim() || undefined;
  if (!jwtKey && !secretKey) {
    req.authError = { code: 'auth_not_configured', message: 'Clerk verification key is not configured' };
    return next();
  }

  const verifyOptions = {
    clockSkewInMs: resolveClockSkewMs(),
  };
  if (jwtKey) {
    verifyOptions.jwtKey = jwtKey;
  }
  if (secretKey) {
    verifyOptions.secretKey = secretKey;
  }

  const authorizedParties = parseCsvEnv(process.env.CLERK_AUTHORIZED_PARTIES);
  if (authorizedParties) {
    verifyOptions.authorizedParties = authorizedParties;
  }

  const issuer = parseCsvEnv(process.env.CLERK_ISSUER);
  const expectedIssuers = issuer ? new Set(issuer) : null;

  try {
    const payload = await verifyToken(token, verifyOptions);
    const subject = typeof payload?.sub === 'string' ? payload.sub.trim() : '';

    if (!subject) {
      req.authError = { code: 'missing_subject', message: 'Verified token lacks subject claim' };
      return next();
    }

    if (expectedIssuers && !expectedIssuers.has(payload.iss)) {
      req.authError = { code: 'invalid_issuer', message: 'Token issuer is not allowed' };
      return next();
    }

    req.user = {
      id: subject,
      sessionId: typeof payload.sid === 'string' ? payload.sid : undefined,
      issuer: typeof payload.iss === 'string' ? payload.iss : undefined,
    };
  } catch (error) {
    req.authError = {
      code: 'invalid_token',
      message: error?.message || 'Invalid or expired authentication token',
    };
  }

  return next();
};

export default attachUser;
