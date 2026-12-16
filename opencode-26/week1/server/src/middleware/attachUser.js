import { verifyToken } from '@clerk/backend';

const DEFAULT_CLOCK_SKEW_MS = 5000;

function parseAuthorizedParties() {
  const raw = process.env.CLERK_AUTHORIZED_PARTIES;
  if (!raw) return undefined;
  const list = raw
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  return list.length > 0 ? list : undefined;
}

function getClockSkewMs() {
  const parsed = Number(process.env.CLERK_CLOCK_SKEW_MS);
  if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 10000) {
    return parsed;
  }
  return DEFAULT_CLOCK_SKEW_MS;
}

function extractBearerToken(req) {
  const authHeader = req.headers?.authorization || '';
  if (!authHeader || typeof authHeader !== 'string') {
    return { token: '', malformed: false };
  }

  if (!authHeader.startsWith('Bearer ')) {
    return { token: '', malformed: true };
  }

  const token = authHeader.slice(7).trim();
  if (!token) {
    return { token: '', malformed: true };
  }

  return { token, malformed: false };
}

const attachUser = async (req, _res, next) => {
  req.user = null;
  req.auth = null;
  req.authError = null;

  const { token, malformed } = extractBearerToken(req);

  if (malformed) {
    req.authError = {
      status: 401,
      code: 'INVALID_AUTH_HEADER',
      message: 'Malformed Authorization header. Expected Bearer token.',
    };
    return next();
  }

  if (!token) {
    return next();
  }

  try {
    const verified = await verifyToken(token, {
      secretKey: process.env.CLERK_SECRET_KEY,
      jwtKey: process.env.CLERK_JWT_KEY || undefined,
      authorizedParties: parseAuthorizedParties(),
      clockSkewInMs: getClockSkewMs(),
    });

    const userId = verified?.sub;
    if (!userId || typeof userId !== 'string') {
      req.authError = {
        status: 401,
        code: 'INVALID_TOKEN_SUBJECT',
        message: 'Token is missing a valid subject claim.',
      };
      return next();
    }

    req.auth = {
      userId,
      sessionId: verified.sid ?? null,
      claims: verified,
    };

    req.user = {
      id: userId,
      userId,
      email: verified.email ?? verified.primary_email_address ?? null,
      claims: verified,
    };

    return next();
  } catch (err) {
    const isExpired =
      err?.reason === 'token-expired' ||
      /expired/i.test(String(err?.message ?? ''));

    req.authError = {
      status: 401,
      code: isExpired ? 'TOKEN_EXPIRED' : 'INVALID_TOKEN',
      message: isExpired
        ? 'Authentication token has expired.'
        : 'Invalid or forged authentication token.',
    };
    return next();
  }
};

export default attachUser;