import { verifyToken } from '@clerk/backend';

const DEFAULT_CLOCK_SKEW_MS = 5000;

const parseAuthorizedParties = (rawValue) => {
  if (!rawValue || typeof rawValue !== 'string') {
    return undefined;
  }

  const parties = rawValue
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  return parties.length > 0 ? parties : undefined;
};

const buildVerifyOptions = () => {
  const jwtKey = process.env.CLERK_JWT_KEY
    ? process.env.CLERK_JWT_KEY.replace(/\\n/g, '\n')
    : undefined;
  const secretKey = process.env.CLERK_SECRET_KEY || undefined;
  const authorizedParties = parseAuthorizedParties(process.env.CLERK_AUTHORIZED_PARTIES);
  const issuer = process.env.CLERK_ISSUER || undefined;
  const parsedSkew = Number(process.env.CLERK_CLOCK_SKEW_MS);
  const clockSkewInMs =
    Number.isFinite(parsedSkew) && parsedSkew >= 0 ? parsedSkew : DEFAULT_CLOCK_SKEW_MS;

  return {
    jwtKey,
    secretKey,
    authorizedParties,
    issuer,
    clockSkewInMs,
  };
};

const unauthorizedResponse = (res, error) =>
  res.status(401).json({
    success: false,
    message: 'Unauthorized',
    error,
  });

const attachUser = async (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (authHeader === undefined) {
    return next();
  }

  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return unauthorizedResponse(res, 'Invalid authorization header');
  }

  const token = authHeader.slice(7).trim();
  if (!token) {
    return unauthorizedResponse(res, 'Missing bearer token');
  }

  const verifyOptions = buildVerifyOptions();
  if (!verifyOptions.jwtKey && !verifyOptions.secretKey) {
    return unauthorizedResponse(res, 'Authentication verifier is not configured');
  }

  try {
    const payload = await verifyToken(token, verifyOptions);
    const userId = payload?.sub;

    if (!userId || typeof userId !== 'string') {
      return unauthorizedResponse(res, 'Token subject is missing');
    }

    req.user = { id: userId };
    return next();
  } catch {
    return unauthorizedResponse(res, 'Invalid or expired authentication token');
  }
};

export default attachUser;
