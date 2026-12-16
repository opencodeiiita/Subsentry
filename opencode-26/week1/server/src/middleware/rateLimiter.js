import { ipKeyGenerator, rateLimit } from 'express-rate-limit';

const DEFAULT_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_API_MAX = 200;
const DEFAULT_GMAIL_MAX = 40;
const DEFAULT_GMAIL_SENSITIVE_MAX = 10;

function parsePositiveInt(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') {
    return fallback;
  }
  const parsed = Number.parseInt(String(raw), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function buildRateLimitKey(req) {
  const userId = req.user?.id || req.auth?.userId;
  if (userId) {
    return `user:${userId}`;
  }
  return `ip:${ipKeyGenerator(req.ip || '127.0.0.1')}`;
}

export function createLimiter({
  windowMs,
  max,
  code,
  message,
  skipInTest = true,
}) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: buildRateLimitKey,
    skip: () =>
      skipInTest &&
      process.env.NODE_ENV === 'test' &&
      process.env.ENABLE_RATE_LIMIT_IN_TEST !== 'true',
    handler: (_req, res, _next, options) => {
      const retryAfter = Math.ceil((options.windowMs || windowMs) / 1000);
      return res.status(options.statusCode || 429).json({
        success: false,
        error: message,
        message,
        code,
        retryAfter,
      });
    },
  });
}

export function createRateLimiters(overrides = {}) {
  const windowMs =
    overrides.windowMs ?? parsePositiveInt(process.env.RATE_LIMIT_WINDOW_MS, DEFAULT_WINDOW_MS);
  const skipInTest = overrides.skipInTest ?? true;

  const apiLimiter = createLimiter({
    windowMs,
    max: overrides.apiMax ?? parsePositiveInt(process.env.RATE_LIMIT_MAX, DEFAULT_API_MAX),
    code: 'RATE_LIMIT_EXCEEDED',
    message: 'Too many requests. Please slow down and try again shortly.',
    skipInTest,
  });

  const gmailLimiter = createLimiter({
    windowMs,
    max: overrides.gmailMax ?? parsePositiveInt(process.env.GMAIL_RATE_LIMIT_MAX, DEFAULT_GMAIL_MAX),
    code: 'GMAIL_RATE_LIMIT_EXCEEDED',
    message: 'Too many Gmail API requests. Please try again later.',
    skipInTest,
  });

  const gmailSensitiveLimiter = createLimiter({
    windowMs,
    max:
      overrides.gmailSensitiveMax ??
      parsePositiveInt(process.env.GMAIL_SENSITIVE_RATE_LIMIT_MAX, DEFAULT_GMAIL_SENSITIVE_MAX),
    code: 'GMAIL_ACTION_RATE_LIMIT_EXCEEDED',
    message: 'Rate limit exceeded for Gmail sync/auth actions. Please wait before retrying.',
    skipInTest,
  });

  return {
    apiLimiter,
    gmailLimiter,
    gmailSensitiveLimiter,
  };
}

const defaultLimiters = createRateLimiters();
export const apiLimiter = defaultLimiters.apiLimiter;
export const gmailLimiter = defaultLimiters.gmailLimiter;
export const gmailSensitiveLimiter = defaultLimiters.gmailSensitiveLimiter;
