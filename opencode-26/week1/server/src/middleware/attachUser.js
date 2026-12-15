import { verifyToken } from '@clerk/backend';

const attachUser = async (req, _res, next) => {
  delete req.user;

  const authHeader = req.headers.authorization;

  if (typeof authHeader !== 'string') {
    return next();
  }

  const match = /^Bearer\s+(\S+)$/i.exec(authHeader);

  if (!match) {
    return next();
  }

  const issuer = process.env.CLERK_ISSUER?.trim();
  const secretKey = process.env.CLERK_SECRET_KEY?.trim();
  const jwtKey = process.env.CLERK_JWT_KEY
    ?.replace(/\\n/g, '\n')
    .trim();

  if (!issuer || (!secretKey && !jwtKey)) {
    return next();
  }

  const authorizedParties = (
    process.env.CLERK_AUTHORIZED_PARTIES || ''
  )
    .split(',')
    .map(value => value.trim())
    .filter(Boolean);

  const audience = process.env.CLERK_AUDIENCE?.trim();

  try {
    const payload = await verifyToken(match[1], {
      ...(jwtKey ? { jwtKey } : { secretKey }),
      issuer,
      clockSkewInMs: 5000,
      ...(authorizedParties.length ? { authorizedParties } : {}),
      ...(audience ? { audience } : {}),
    });

    const now = Math.floor(Date.now() / 1000);

    if (
      payload.iss !== issuer ||
      typeof payload.sub !== 'string' ||
      !payload.sub.trim() ||
      !Number.isFinite(payload.exp) ||
      payload.exp <= now ||
      !Number.isFinite(payload.nbf) ||
      payload.nbf > now + 5
    ) {
      return next();
    }

    req.user = { id: payload.sub };
  } catch {
    // Invalid tokens must never establish a user identity.
  }

  return next();
};

export default attachUser;
