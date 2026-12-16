import { rateLimit } from 'express-rate-limit';

const MINUTE = 60 * 1000;

const toPositiveInt = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

/**
 * Rate limiting is skipped when NODE_ENV=test (so test suites are never
 * locked out) unless RATE_LIMIT_ENABLED=true, and it can be switched off in
 * any environment with RATE_LIMIT_ENABLED=false.
 */
export const isRateLimitEnabled = () => {
  if (process.env.RATE_LIMIT_ENABLED === 'false') return false;
  if (process.env.RATE_LIMIT_ENABLED === 'true') return true;
  return process.env.NODE_ENV !== 'test';
};

/**
 * Consistent 429 payload the Next.js client can surface directly.
 */
export const rateLimitHandler = (req, res, _next, options) => {
  res.status(options.statusCode).json({
    success: false,
    error: options.message,
  });
};

/**
 * Builds a limiter keyed by the authenticated user when available,
 * falling back to the client IP.
 */
export const createRateLimiter = ({
  windowMs = 15 * MINUTE,
  limit = 100,
  message = 'Too many requests, please try again later.',
  enabled,
} = {}) =>
  rateLimit({
    windowMs,
    limit,
    message,
    statusCode: 429,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: rateLimitHandler,
    keyGenerator: (req) => (req.user?.id ? `user:${req.user.id}` : `ip:${req.ip}`),
    validate: { keyGeneratorIpFallback: false },
    skip: () => (enabled === undefined ? !isRateLimitEnabled() : !enabled),
  });

/** General limit for every /api route. */
export const apiLimiter = createRateLimiter({
  windowMs: toPositiveInt(process.env.RATE_LIMIT_WINDOW_MS, 15 * MINUTE),
  limit: toPositiveInt(process.env.RATE_LIMIT_MAX, 300),
});

/** Limit for all /api/gmail/* routes. */
export const gmailLimiter = createRateLimiter({
  windowMs: 15 * MINUTE,
  limit: toPositiveInt(process.env.GMAIL_RATE_LIMIT_MAX, 60),
  message: 'Too many Gmail requests, please slow down and try again shortly.',
});

/** Stricter limit for expensive / sensitive Gmail actions (auth, sync, save). */
export const gmailStrictLimiter = createRateLimiter({
  windowMs: 15 * MINUTE,
  limit: toPositiveInt(process.env.GMAIL_STRICT_RATE_LIMIT_MAX, 10),
  message: 'Too many Gmail sync attempts, please wait a few minutes and try again.',
});
