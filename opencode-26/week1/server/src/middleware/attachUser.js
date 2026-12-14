import { verifyToken } from '@clerk/backend';

const CLOCK_SKEW_MS = 5000;

const parseAuthorizedParties = () => {
  const raw = process.env.CLERK_AUTHORIZED_PARTIES;
  if (!raw || !raw.trim()) {
    return undefined;
  }
  const parties = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return parties.length > 0 ? parties : undefined;
};

const extractBearerToken = (authHeader) => {
  if (typeof authHeader !== 'string') {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match ? match[1].trim() : null;
};

const attachUser = async (req, _res, next) => {
  req.user = undefined;
  req.authError = undefined;

  const token = extractBearerToken(req.headers.authorization);
  if (!token) {
    return next();
  }

  const jwtKey = process.env.CLERK_JWT_KEY;
  const secretKey = process.env.CLERK_SECRET_KEY;

  if (!jwtKey && !secretKey) {
    req.authError = 'Authentication verification is not configured';
    return next();
  }

  try {
    const verifyOptions = {
      clockSkewInMs: CLOCK_SKEW_MS,
    };

    if (jwtKey) {
      verifyOptions.jwtKey = jwtKey;
    } else {
      verifyOptions.secretKey = secretKey;
    }

    const authorizedParties = parseAuthorizedParties();
    if (authorizedParties) {
      verifyOptions.authorizedParties = authorizedParties;
    }

    const payload = await verifyToken(token, verifyOptions);
    const expectedIssuer = process.env.CLERK_JWT_ISSUER?.trim();

    if (expectedIssuer && payload.iss !== expectedIssuer) {
      req.authError = 'Invalid token issuer';
      return next();
    }

    if (typeof payload.sub !== 'string' || payload.sub.trim().length === 0) {
      req.authError = 'Token missing subject claim';
      return next();
    }

    req.user = { id: payload.sub };
    return next();
  } catch {
    req.user = undefined;
    req.authError = 'Invalid or expired authentication token';
    return next();
  }
};

export default attachUser;
