import { verifyToken } from '@clerk/backend';

const DEFAULT_CLOCK_SKEW_MS = 5000;

const parseAuthorizedParties = (rawValue) => {
  if (!rawValue || typeof rawValue !== 'string') {
    return undefined;
  }

  const parties = rawValue
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);

  return parties.length > 0 ? parties : undefined;
};

const parseClockSkewMs = (rawValue) => {
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return DEFAULT_CLOCK_SKEW_MS;
  }

  const parsed = Number(rawValue);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_CLOCK_SKEW_MS;
  }

  return parsed;
};

const normalizeJwtKey = (rawKey) => {
  if (!rawKey || typeof rawKey !== 'string') {
    return undefined;
  }

  return rawKey.replace(/\\n/g, '\n').trim() || undefined;
};

const classifyVerificationError = (err) => {
  const reason = String(err?.reason || err?.code || '').toLowerCase();
  const message = String(err?.message || '').toLowerCase();

  if (reason.includes('expired') || message.includes('expired')) {
    return { code: 'TOKEN_EXPIRED', message: 'Token has expired' };
  }

  if (reason.includes('not-active') || reason.includes('nbf') || message.includes('not active')) {
    return { code: 'TOKEN_NOT_ACTIVE', message: 'Token is not active yet' };
  }

  if (reason.includes('issuer') || message.includes('issuer')) {
    return { code: 'INVALID_ISSUER', message: 'Invalid token issuer' };
  }

  return { code: 'INVALID_TOKEN', message: 'Invalid or unverifiable Bearer token' };
};

export const verifyClerkToken = async (token) => {
  const jwtKey = normalizeJwtKey(process.env.CLERK_JWT_KEY);
  const secretKey = process.env.CLERK_SECRET_KEY?.trim() || undefined;

  if (!jwtKey && !secretKey) {
    const configError = new Error('Clerk verification key is not configured');
    configError.code = 'AUTH_NOT_CONFIGURED';
    throw configError;
  }

  const options = {
    clockSkewInMs: parseClockSkewMs(process.env.CLERK_CLOCK_SKEW_MS),
  };

  if (jwtKey) {
    options.jwtKey = jwtKey;
  }

  if (secretKey) {
    options.secretKey = secretKey;
  }

  const authorizedParties = parseAuthorizedParties(process.env.CLERK_AUTHORIZED_PARTIES);
  if (authorizedParties) {
    options.authorizedParties = authorizedParties;
  }

  const payload = await verifyToken(token, options);

  if (!payload || typeof payload.sub !== 'string' || !payload.sub.trim()) {
    const subError = new Error('Token is missing a valid subject claim');
    subError.code = 'INVALID_TOKEN';
    throw subError;
  }

  if (typeof payload.exp !== 'number') {
    const expError = new Error('Token is missing a valid exp claim');
    expError.code = 'INVALID_TOKEN';
    throw expError;
  }

  if (typeof payload.iss !== 'string' || !payload.iss.trim()) {
    const issError = new Error('Token is missing a valid iss claim');
    issError.code = 'INVALID_ISSUER';
    throw issError;
  }

  const expectedIssuer = process.env.CLERK_ISSUER?.trim();
  if (expectedIssuer && payload.iss !== expectedIssuer) {
    const issMismatch = new Error('Token issuer does not match expected Clerk issuer');
    issMismatch.code = 'INVALID_ISSUER';
    throw issMismatch;
  }

  return payload;
};

const attachUser = async (req, _res, next) => {
  req.user = undefined;
  req.authError = undefined;

  const authHeader = req.headers.authorization;
  if (authHeader === undefined) {
    return next();
  }

  if (typeof authHeader !== 'string') {
    req.authError = {
      code: 'INVALID_AUTH_HEADER',
      message: 'Invalid Authorization header format',
    };
    return next();
  }

  const match = authHeader.match(/^Bearer\s+(\S+)$/i);
  if (!match) {
    req.authError = {
      code: 'INVALID_AUTH_HEADER',
      message: 'Authorization header must use Bearer <token> format',
    };
    return next();
  }

  const token = match[1].trim();

  try {
    const payload = await verifyClerkToken(token);
    req.user = {
      id: payload.sub,
      sessionId: payload.sid || null,
      issuer: payload.iss,
    };
  } catch (err) {
    if (err?.code === 'AUTH_NOT_CONFIGURED') {
      req.authError = {
        code: 'AUTH_NOT_CONFIGURED',
        message: 'Authentication verification is not configured',
      };
    } else {
      req.authError = classifyVerificationError(err);
    }
  }

  return next();
};

export default attachUser;
