import { verifyToken } from '@clerk/backend';

const DEFAULT_CLOCK_SKEW_MS = 5000;

const parseCsvEnv = (value) => {
  if (!value || typeof value !== 'string') {
    return undefined;
  }
  const items = value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
};

const normalizeJwtKey = (rawKey) => {
  if (!rawKey || typeof rawKey !== 'string') {
    return undefined;
  }
  return rawKey.replace(/\\n/g, '\n').trim() || undefined;
};

const extractBearerToken = (authHeader) => {
  if (typeof authHeader !== 'string') {
    return { present: false, token: null, malformed: false };
  }

  const trimmed = authHeader.trim();
  if (!trimmed) {
    return { present: false, token: null, malformed: false };
  }

  const match = /^Bearer\s+(\S+)$/i.exec(trimmed);
  if (!match) {
    return { present: true, token: null, malformed: true };
  }

  return { present: true, token: match[1], malformed: false };
};

const buildVerifyOptions = () => {
  const jwtKey = normalizeJwtKey(process.env.CLERK_JWT_KEY);
  const secretKey = process.env.CLERK_SECRET_KEY?.trim() || undefined;
  const authorizedParties = parseCsvEnv(process.env.CLERK_AUTHORIZED_PARTIES);
  const audience = parseCsvEnv(process.env.CLERK_AUDIENCE);

  const parsedSkew = Number(process.env.CLERK_CLOCK_SKEW_MS);
  const clockSkewInMs =
    Number.isFinite(parsedSkew) && parsedSkew >= 0 ? parsedSkew : DEFAULT_CLOCK_SKEW_MS;

  const options = {
    clockSkewInMs,
  };

  if (jwtKey) {
    options.jwtKey = jwtKey;
  }
  if (secretKey) {
    options.secretKey = secretKey;
  }
  if (authorizedParties) {
    options.authorizedParties = authorizedParties;
  }
  if (audience) {
    options.audience = audience.length === 1 ? audience[0] : audience;
  }

  return options;
};

const sendUnauthorized = (res, error) => {
  return res.status(401).json({
    success: false,
    message: 'Unauthorized',
    error,
  });
};

const attachUser = async (req, res, next) => {
  const { present, token, malformed } = extractBearerToken(req.headers.authorization);

  // No Authorization header: leave req.user unset (x-user-id is never accepted)
  if (!present) {
    return next();
  }

  if (malformed || !token) {
    return sendUnauthorized(res, 'Malformed Authorization header');
  }

  const verifyOptions = buildVerifyOptions();
  if (!verifyOptions.jwtKey && !verifyOptions.secretKey) {
    return sendUnauthorized(res, 'Authentication verifier is not configured');
  }

  try {
    const claims = await verifyToken(token, verifyOptions);

    if (
      !claims ||
      typeof claims.sub !== 'string' ||
      !claims.sub.trim() ||
      typeof claims.iss !== 'string' ||
      !claims.iss.trim()
    ) {
      return sendUnauthorized(res, 'Invalid token claims');
    }

    const allowedIssuers = parseCsvEnv(process.env.CLERK_ISSUER);
    if (allowedIssuers && !allowedIssuers.includes(claims.iss)) {
      return sendUnauthorized(res, 'Invalid token issuer');
    }

    req.user = {
      id: claims.sub,
      sessionId: typeof claims.sid === 'string' ? claims.sid : null,
      claims,
    };

    return next();
  } catch {
    return sendUnauthorized(res, 'Invalid or expired authentication token');
  }
};

export default attachUser;
