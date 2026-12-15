
import { verifyToken } from '@clerk/backend';

const attachUser = async (req, res, next) => {
  const authHeader = req.headers.authorization || '';

  if (!authHeader.startsWith('Bearer ')) {
    return next();
  }

  const token = authHeader.slice(7).trim();

  if (!token) {
    return next();
  }

  const {
    CLERK_JWT_KEY,
    CLERK_ISSUER,
    CLERK_AUTHORIZED_PARTIES,
  } = process.env;

  // Fail closed if Clerk configuration is missing.
  if (!CLERK_JWT_KEY || !CLERK_ISSUER || !CLERK_AUTHORIZED_PARTIES) {
    console.error('Clerk authentication configuration is missing.');

    return res.status(503).json({
      message: 'Authentication service is not configured.',
    });
  }

  const authorizedParties = CLERK_AUTHORIZED_PARTIES
    .split(',')
    .map((party) => party.trim())
    .filter(Boolean);

  try {
    const result = await verifyToken(token, {
      jwtKey: CLERK_JWT_KEY,
      issuer: CLERK_ISSUER,
      authorizedParties,
    });

    if (result.errors?.length || !result.sub) {
  return next();
}

req.user = { id: result.sub };

    return next();
  } catch (error) {
    console.error('Clerk token verification failed:', error.message);
    return next();
  }
};

export default attachUser;
