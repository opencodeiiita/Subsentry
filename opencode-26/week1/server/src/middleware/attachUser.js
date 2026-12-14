import { verifyToken } from '@clerk/backend';

const attachUser = async (req, _res, next) => {
  const authHeader = req.headers.authorization || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);

  // No Bearer token: leave req.user unset.
  // Public routes must remain accessible.
  if (!match) {
    return next();
  }

  const token = match[1].trim();

  if (!token) {
    return next();
  }

  const jwtKey = process.env.CLERK_JWT_KEY;
  const secretKey = process.env.CLERK_SECRET_KEY;
  const issuer = process.env.CLERK_ISSUER;
  // Fail closed if verification configuration is incomplete.
  if ((!jwtKey && !secretKey) || !issuer) {
    return next();
  }

  const authorizedParties = process.env.CLERK_AUTHORIZED_PARTIES
    ?.split(',')
    .map((party) => party.trim())
    .filter(Boolean);

  const options = {
    ...(jwtKey ? { jwtKey } : { secretKey }),
    issuer,
    clockSkewInMs: 5000,
    ...(authorizedParties?.length ? { authorizedParties } : {}),
  };

    try {
    const result = await verifyToken(token, options);

    if (result.errors?.length || typeof result.sub !== 'string' || !result.sub.trim()) {
      return next();
    }

    req.user = { id: result.sub };
    return next();
  } catch {
    // Invalid, expired, or forged tokens never create an authenticated user.
    return next();
  }
};

export default attachUser;
