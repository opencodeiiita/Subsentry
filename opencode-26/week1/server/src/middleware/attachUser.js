import { importSPKI, jwtVerify } from 'jose';
import requireAuth from './requireAuth.js';

let cachedPem;
let publicKey;

async function verifySession(token) {
  const issuer = process.env.CLERK_ISSUER;
  const pem = process.env.CLERK_JWT_KEY?.replace(/\\n/g, '\n');
  if (!issuer || !pem) return null;
  if (cachedPem !== pem) {
    publicKey = importSPKI(pem, 'RS256');
    cachedPem = pem;
  }

  const { payload } = await jwtVerify(token, await publicKey, {
    algorithms: ['RS256'],
    issuer,
    audience: process.env.CLERK_AUDIENCE || undefined,
    requiredClaims: ['sub', 'exp', 'nbf'],
    clockTolerance: 5,
  });

  // Permit small clock differences for nbf, never extend expiration.
  if (payload.exp <= Date.now() / 1000) return null;
  if (typeof payload.sub !== 'string' || !payload.sub.trim()) return null;

  const parties = process.env.CLERK_AUTHORIZED_PARTIES;
  if (parties && (!payload.azp || !parties.split(',').map(s => s.trim()).includes(payload.azp))) {
    return null;
  }
  return { id: payload.sub };
}

export default async function attachUser(req, res, next) {
  // Alerts and analytics also register this middleware at router level.
  if (req.user) return next();
  if (req.method === 'GET' && /^\/(?:api\/gmail\/callback\/?)?$/i.test(req.path)) {
    return next();
  }

  const match = /^Bearer +([^\s]+)$/i.exec(req.headers.authorization || '');
  if (match) {
    try {
      req.user = await verifySession(match[1]);
    } catch {
      // Keep verification details and credentials out of responses.
      req.user = null;
    }
  }

  if (/^\/api\/(subscriptions|analytics|alerts|gmail)(\/|$)/i.test(req.path)) {
    return requireAuth(req, res, next);
  }
  return next();
}
