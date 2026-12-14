import crypto from 'node:crypto';
import { verifyToken } from '@clerk/backend';
import { TokenVerificationErrorReason } from '@clerk/backend/errors';

const DEFAULT_CLOCK_SKEW_MS = 5000;
const BEARER_SCHEME_REGEX = /^bearer /i;

// Failure reasons that point at this server's configuration rather than at
// the token being verified
const CONFIG_ERROR_REASONS = new Set([
  TokenVerificationErrorReason.InvalidSecretKey,
  TokenVerificationErrorReason.LocalJWKMissing,
  TokenVerificationErrorReason.RemoteJWKFailedToLoad,
  TokenVerificationErrorReason.RemoteJWKInvalid,
  TokenVerificationErrorReason.RemoteJWKMissing,
  TokenVerificationErrorReason.JWKFailedToResolve,
]);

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
  // Number('') is 0, so an empty or blank value has to fall through to the default
  const rawClockSkew = process.env.CLERK_CLOCK_SKEW_MS;
  const parsedSkew = rawClockSkew?.trim() ? Number(rawClockSkew) : NaN;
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

/**
 * Report why a bearer token was rejected.
 * Only the failure reason is logged, never the token, its claims, or key material.
 */
export const logVerificationFailure = (error) => {
  const reason = error?.reason ?? error?.name ?? 'Error';

  if (CONFIG_ERROR_REASONS.has(reason)) {
    console.error(
      `[Auth] Clerk JWT verification is misconfigured (reason: ${reason}). Check CLERK_JWT_KEY and CLERK_SECRET_KEY.`
    );
  } else {
    console.warn(`[Auth] Rejected bearer token (reason: ${reason})`);
  }
};

/**
 * Log auth configuration problems so they are visible at startup.
 * Key material is never logged.
 */
export const checkAuthConfig = () => {
  const { jwtKey, secretKey } = buildVerifyOptions();

  if (!jwtKey && !secretKey) {
    console.error(
      '[Auth] Neither CLERK_JWT_KEY nor CLERK_SECRET_KEY is set. Every request with a bearer token will be rejected with 401.'
    );
    return;
  }

  if (!jwtKey) {
    return;
  }

  // @clerk/backend also accepts several PEM keys in one variable, separated by commas
  const allKeysValid = jwtKey
    .split(',')
    .filter(Boolean)
    .every((value) => {
      try {
        const pem = value.trim();
        return (
          pem.startsWith('-----BEGIN PUBLIC KEY-----') &&
          crypto.createPublicKey(pem).asymmetricKeyType === 'rsa'
        );
      } catch {
        return false;
      }
    });

  if (!allKeysValid) {
    console.error(
      '[Auth] CLERK_JWT_KEY is not a valid RSA public key in PEM format. Every request with a bearer token will be rejected with 401.'
    );
  }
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

  if (typeof authHeader !== 'string' || !BEARER_SCHEME_REGEX.test(authHeader)) {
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
  } catch (error) {
    logVerificationFailure(error);
    return unauthorizedResponse(res, 'Invalid or expired authentication token');
  }
};

export default attachUser;
