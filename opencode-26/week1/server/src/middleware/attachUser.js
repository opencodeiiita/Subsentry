import { createRemoteJWKSet, importSPKI, jwtVerify } from 'jose';
import requireAuth from './requireAuth.js';

const verified = Symbol('verified');
const protectedApi = /^\/api\/(subscriptions|analytics|alerts|gmail)(?:\/|$)/i;
let verificationKey;

const getVerificationKey = () => {
  if (verificationKey) return verificationKey;

  const { CLERK_JWT_KEY, CLERK_SECRET_KEY } = process.env;
  if (CLERK_JWT_KEY) {
    verificationKey = importSPKI(CLERK_JWT_KEY.replace(/\\n/g, '\n'), 'RS256');
  } else if (CLERK_SECRET_KEY) {
    verificationKey = createRemoteJWKSet(new URL('https://api.clerk.com/v1/jwks'), {
      headers: { Authorization: 'Bearer ' + CLERK_SECRET_KEY },
    });
  } else {
    throw new Error('Missing Clerk verification key');
  }
  return verificationKey;
};

const verifyUser = async (token) => {
  const issuer = process.env.CLERK_ISSUER;
  if (!issuer) return null;

  const audience = process.env.CLERK_AUDIENCE || undefined;
  const { payload } = await jwtVerify(token, await getVerificationKey(), {
    algorithms: ['RS256'],
    issuer,
    audience,
    requiredClaims: ['sub', 'exp', 'nbf'],
    clockTolerance: 5,
  });

  // Allow small differences in clocks for nbf, never extend the expiry.
  if (payload.exp <= Date.now() / 1000) return null;
  if (!audience && payload.aud !== undefined) return null;
  const parties = process.env.CLERK_AUTHORIZED_PARTIES?.split(',')
    .map(origin => origin.trim()).filter(Boolean);
  if (parties?.length && !parties.includes(payload.azp)) return null;
  if (typeof payload.sub !== 'string' || !payload.sub.trim()) return null;
  return { id: payload.sub };
};

const attachUser = async (req, res, next) => {
  // Analytics and alerts also mount this middleware on their routers.
  if (req[verified]) return next();
  delete req.user;
  const publicPath = req.path === '/' || /^\/api\/gmail\/callback\/?$/i.test(req.path);
  if (publicPath && ['GET', 'HEAD'].includes(req.method)) {
    return next();
  }

  const match = /^Bearer +(\S+)$/i.exec(req.headers.authorization || '');
  if (match) {
    try {
      const user = await verifyUser(match[1]);
      if (user) {
        req.user = user;
        req[verified] = true;
      }
    } catch {
      // Never expose token, key or verification details in the response.
    }
  }
  // This middleware runs before Express matches the routers mounted in app.js.
  // Preserve 404 for unknown API groups without forwarding unauthenticated requests.
  if (!req.user && !req.baseUrl && /^\/api\//i.test(req.path) && !protectedApi.test(req.path)) {
    return res.sendStatus(404);
  }
  return requireAuth(req, res, next);
};

export default attachUser;
