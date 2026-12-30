import { verifyToken } from '@clerk/backend';

const DEFAULT_CLOCK_SKEW_MS = 5000;

function normalizeOrigin(rawOrigin) {
  if (typeof rawOrigin !== 'string') {
    throw new Error('CLERK_AUTHORIZED_PARTIES entries must be strings');
  }
  const trimmed = rawOrigin.trim().replace(/\/+$/, '');
  if (!trimmed || trimmed.includes('*')) {
    throw new Error(`Invalid authorized party origin: "${rawOrigin}"`);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid authorized party origin URL: "${rawOrigin}"`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`Authorized party must use http or https: "${rawOrigin}"`);
  }
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error(`Authorized party must be an origin without path/query: "${rawOrigin}"`);
  }
  return parsed.origin;
}

export function parseAuthorizedParties() {
  const raw = process.env.CLERK_AUTHORIZED_PARTIES;
  if (!raw || typeof raw !== 'string' || !raw.trim()) {
    return null;
  }
  const parts = raw
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    return null;
  }
  return parts.map(normalizeOrigin);
}

export function parseClerkIssuer() {
  const raw = process.env.CLERK_ISSUER;
  if (!raw || typeof raw !== 'string' || !raw.trim()) {
    return null;
  }
  const trimmed = raw.trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`CLERK_ISSUER is not a valid URL: "${raw}"`);
  }
  const isProd = process.env.NODE_ENV === 'production';
  if (isProd ? parsed.protocol !== 'https:' : !['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`CLERK_ISSUER must use https (or http in non-production): "${raw}"`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`CLERK_ISSUER must not contain query or hash: "${raw}"`);
  }
  return `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname}`;
}

export function validateClerkAuthConfig() {
  const authorizedParties = parseAuthorizedParties();
  if (!authorizedParties || authorizedParties.length === 0) {
    throw new Error(
      'CLERK_AUTHORIZED_PARTIES is required and must list at least one comma-separated origin (e.g. http://localhost:3000).'
    );
  }

  const issuer = parseClerkIssuer();
  if (process.env.NODE_ENV === 'production') {
    if (!issuer) {
      throw new Error('CLERK_ISSUER is required in production.');
    }
    const hasKey =
      Boolean(process.env.CLERK_SECRET_KEY?.trim()) ||
      Boolean(process.env.CLERK_JWT_KEY?.trim());
    if (!hasKey) {
      throw new Error('Either CLERK_SECRET_KEY or CLERK_JWT_KEY is required in production.');
    }
  }

  return { authorizedParties, issuer };
}

function getClockSkewMs() {
  const parsed = Number(process.env.CLERK_CLOCK_SKEW_MS);
  if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 10000) {
    return parsed;
  }
  return DEFAULT_CLOCK_SKEW_MS;
}

function extractBearerToken(req) {
  const authHeader = req.headers?.authorization || '';
  if (!authHeader || typeof authHeader !== 'string') {
    return { token: '', malformed: false };
  }

  if (!authHeader.startsWith('Bearer ')) {
    return { token: '', malformed: true };
  }

  const token = authHeader.slice(7).trim();
  if (!token) {
    return { token: '', malformed: true };
  }

  return { token, malformed: false };
}

const attachUser = async (req, _res, next) => {
  req.user = null;
  req.auth = null;
  req.authError = null;

  const { token, malformed } = extractBearerToken(req);

  if (malformed) {
    req.authError = {
      status: 401,
      code: 'INVALID_AUTH_HEADER',
      message: 'Malformed Authorization header. Expected Bearer token.',
    };
    return next();
  }

  if (!token) {
    return next();
  }

  try {
    const authorizedParties = parseAuthorizedParties();
    const expectedIssuer = parseClerkIssuer();
    const hasVerificationKey =
      Boolean(process.env.CLERK_SECRET_KEY?.trim()) ||
      Boolean(process.env.CLERK_JWT_KEY?.trim());

    if (!authorizedParties || authorizedParties.length === 0 || !hasVerificationKey) {
      req.authError = {
        status: 401,
        code: 'AUTH_CONFIG_ERROR',
        message: 'Authentication configuration is incomplete.',
      };
      return next();
    }

    const verified = await verifyToken(token, {
      secretKey: process.env.CLERK_SECRET_KEY || undefined,
      jwtKey: process.env.CLERK_JWT_KEY || undefined,
      authorizedParties,
      clockSkewInMs: getClockSkewMs(),
    });

    const tokenIssuer =
      typeof verified?.iss === 'string' ? verified.iss.trim().replace(/\/+$/, '') : '';
    let issuerValid = false;
    if (tokenIssuer) {
      if (expectedIssuer) {
        issuerValid = tokenIssuer === expectedIssuer;
      } else {
        try {
          const parsedIss = new URL(tokenIssuer);
          issuerValid =
            process.env.NODE_ENV === 'production'
              ? parsedIss.protocol === 'https:'
              : ['http:', 'https:'].includes(parsedIss.protocol);
        } catch {
          issuerValid = false;
        }
      }
    }

    if (!issuerValid) {
      req.authError = {
        status: 401,
        code: 'INVALID_TOKEN_ISSUER',
        message: 'Token issuer is not trusted.',
      };
      return next();
    }

    const userId = verified?.sub;
    if (!userId || typeof userId !== 'string') {
      req.authError = {
        status: 401,
        code: 'INVALID_TOKEN_SUBJECT',
        message: 'Token is missing a valid subject claim.',
      };
      return next();
    }

    req.auth = {
      userId,
      sessionId: verified.sid ?? null,
      claims: verified,
    };

    req.user = {
      id: userId,
      userId,
      email: verified.email ?? verified.primary_email_address ?? null,
      claims: verified,
    };

    return next();
  } catch (err) {
    const isExpired =
      err?.reason === 'token-expired' ||
      /expired/i.test(String(err?.message ?? ''));

    req.authError = {
      status: 401,
      code: isExpired ? 'TOKEN_EXPIRED' : 'INVALID_TOKEN',
      message: isExpired
        ? 'Authentication token has expired.'
        : 'Invalid or forged authentication token.',
    };
    return next();
  }
};

export default attachUser;