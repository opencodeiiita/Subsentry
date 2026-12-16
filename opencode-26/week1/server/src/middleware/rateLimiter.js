import rateLimit from 'express-rate-limit';

const parsePositiveInt = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const isDevEnv = () =>
  process.env.NODE_ENV !== 'production' && process.env.NODE_ENV !== 'test';

export const createRateLimiter = ({
  windowMs = 15 * 60 * 1000,
  limit = 100,
  message = 'Too many requests. Please try again later.',
  skipInTest = true,
} = {}) =>
  rateLimit({
    windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    skip: () =>
      skipInTest &&
      process.env.NODE_ENV === 'test' &&
      process.env.ENABLE_RATE_LIMIT_IN_TEST !== 'true',
    handler: (_req, res, _next, options) => {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((options.windowMs || windowMs) / 1000)
      );

      res.setHeader('Retry-After', String(retryAfterSeconds));
      return res.status(options.statusCode || 429).json({
        success: false,
        error: message,
        code: 'RATE_LIMIT_EXCEEDED',
        retryAfter: retryAfterSeconds,
      });
    },
  });

export const createApiRateLimiters = (overrides = {}) => {
  const generalWindowMs = parsePositiveInt(
    overrides.apiWindowMs ?? process.env.API_RATE_LIMIT_WINDOW_MS,
    15 * 60 * 1000
  );
  const generalLimit = parsePositiveInt(
    overrides.apiMax ?? process.env.API_RATE_LIMIT_MAX,
    isDevEnv() ? 300 : 100
  );

  const gmailWindowMs = parsePositiveInt(
    overrides.gmailWindowMs ?? process.env.GMAIL_RATE_LIMIT_WINDOW_MS,
    15 * 60 * 1000
  );
  const gmailLimit = parsePositiveInt(
    overrides.gmailMax ?? process.env.GMAIL_RATE_LIMIT_MAX,
    isDevEnv() ? 100 : 30
  );

  const gmailStrictWindowMs = parsePositiveInt(
    overrides.gmailStrictWindowMs ?? process.env.GMAIL_STRICT_RATE_LIMIT_WINDOW_MS,
    15 * 60 * 1000
  );
  const gmailStrictLimit = parsePositiveInt(
    overrides.gmailStrictMax ?? process.env.GMAIL_STRICT_RATE_LIMIT_MAX,
    isDevEnv() ? 30 : 10
  );

  const skipInTest = overrides.skipInTest ?? true;

  return {
    apiRateLimiter: createRateLimiter({
      windowMs: generalWindowMs,
      limit: generalLimit,
      message: 'Too many API requests. Please try again later.',
      skipInTest,
    }),
    gmailRateLimiter: createRateLimiter({
      windowMs: gmailWindowMs,
      limit: gmailLimit,
      message: 'Too many Gmail API requests. Please slow down and try again shortly.',
      skipInTest,
    }),
    gmailStrictRateLimiter: createRateLimiter({
      windowMs: gmailStrictWindowMs,
      limit: gmailStrictLimit,
      message: 'Too many Gmail auth or sync requests. Please wait before retrying.',
      skipInTest,
    }),
  };
};