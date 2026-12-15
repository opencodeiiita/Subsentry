import { verifyToken } from '@clerk/backend';

const DEFAULT_CLOCK_SKEW_MS = 5000;

const parseAuthorizedParties = (raw) => {
  if (!raw || typeof raw !== 'string') {
    return undefined;
  }

  const parties = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);

  return parties.length > 0 ? parties : undefined;
};

const parseClockSkewMs = (raw) => {
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_CLOCK_SKEW_MS;
  }

  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_CLOCK_SKEW_MS;
  }

  return parsed;
};

const normalizeJwtKey = (raw) => {
  if (!raw || typeof raw !== 'string') {
    return undefined;
  }

  const trimmed = raw.trim();
  return trimmed ? trimmed.replace(/\\n/g, '\n') : undefined;
};

const extractBearerToken = (authHeader) => {
  if (typeof authHeader !== 'string') {
    return { present: false, token: null };
  }

  const trimmed = authHeader.trim();
  if (!trimmed) {
    return { present: false, token: null };
  }

  const match = /^Bearer\s+(\S+)$/i.exec(trimmed);
  if (!match) {
    return { present: true, token: null };
  }

  return { present: true, token: match[1] };
};

const attachUser = async (req, _res, next) => {
  // Always clear any pre-existing user/auth state; never trust x-user-id headers.
  req.user = undefined;
  req.authError = undefined;

  const { present, token } = extractBearerToken(req.headers.authorization);

  if (!present) {
    return next();
  }

  if (!token) {
    req.authError = {
      code: 'MALFORMED_AUTHORIZATION_HEADER',
      message: 'Malformed Authorization header',
    };
    return next();
  }

  const jwtKey = normalizeJwtKey(process.env.CLERK_JWT_KEY);
  const secretKey = process.env.CLERK_SECRET_KEY?.trim() || undefined;

  if (!jwtKey && !secretKey) {
    req.authError = {
      code: 'AUTH_MISCONFIGURED',
      message: 'Authentication verifier is not configured',
    };
    return next();
  }

  const verifyOptions = {
    clockSkewInMs: parseClockSkewMs(process.env.CLERK_CLOCK_SKEW_IN_MS),
  };

  if (jwtKey) {
    verifyOptions.jwtKey = jwtKey;
  } else {
    verifyOptions.secretKey = secretKey;
  }

  const authorizedParties = parseAuthorizedParties(process.env.CLERK_AUTHORIZED_PARTIES);
  if (authorizedParties) {
    verifyOptions.authorizedParties = authorizedParties;
  }

  try {
    const payload = await verifyToken(token, verifyOptions);

    const expectedIssuer = process.env.CLERK_ISSUER?.trim();
    const hasValidIssuer =
      typeof payload?.iss === 'string' &&
      payload.iss.trim().length > 0 &&
      (!expectedIssuer || payload.iss === expectedIssuer);

    const hasValidExp = typeof payload?.exp === 'number' && Number.isFinite(payload.exp);
    const userId = typeof payload?.sub === 'string' ? payload.sub.trim() : '';

    if (!userId || !hasValidIssuer || !hasValidExp) {
      req.authError = {
        code: 'INVALID_TOKEN_CLAIMS',
        message: 'Invalid authentication token claims',
      };
      return next();
    }

    req.user = {
      id: userId,
      sessionId: payload.sid || null,
      issuer: payload.iss,
    };
  } catch (error) {
    req.authError = {
      code: error?.reason || 'INVALID_TOKEN',
      message: 'Invalid or expired authentication token',
    };
  }

  return next();
};

export default attachUser;
