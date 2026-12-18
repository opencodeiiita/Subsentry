import { rateLimit, ipKeyGenerator } from 'express-rate-limit';

const DEFAULT_WINDOW_MS = 15 * 60 * 1000;

function parsePositiveInt(rawValue, fallback) {
  const parsed = Number.parseInt(rawValue, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function createRateLimiter({
  windowMs = parsePositiveInt(process.env.RATE_LIMIT_WINDOW_MS, DEFAULT_WINDOW_MS),
  max = 100,
  message = 'Too many requests. Please try again later.',
  code = 'RATE_LIMIT_EXCEEDED',
  skipInTest = true,
} = {}) {
  const retryAfterSeconds = Math.max(1, Math.ceil(windowMs / 1000));

  return rateLimit({
    windowMs,
    max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req) => {
      if (req.user?.id) {
        return `user:${req.user.id}`;
      }
      const clientIp = req.ip || req.socket?.remoteAddress || '127.0.0.1';
      return ipKeyGenerator(clientIp);
    },
    skip: () => {
      if (!skipInTest) {
        return false;
      }
      return (
        process.env.NODE_ENV === 'test' &&
        process.env.ENABLE_RATE_LIMIT_IN_TEST !== 'true'
      );
    },
    handler: (_req, res, _next, options) => {
      const retryAfter = Math.max(
        1,
        Math.ceil((options?.windowMs ?? windowMs) / 1000) || retryAfterSeconds
      );
      res.set('Retry-After', String(retryAfter));
      return res.status(options?.statusCode ?? 429).json({
        success: false,
        error: message,
        message,
        code,
        retryAfter,
      });
    },
  });
}

export const apiRateLimiter = createRateLimiter({
  max: parsePositiveInt(process.env.RATE_LIMIT_MAX, 100),
  message: 'Too many API requests. Please try again later.',
});

export const gmailRateLimiter = createRateLimiter({
  max: parsePositiveInt(process.env.GMAIL_RATE_LIMIT_MAX, 30),
  message: 'Too many Gmail requests. Please try again later.',
});

export const gmailStrictRateLimiter = createRateLimiter({
  max: parsePositiveInt(process.env.GMAIL_STRICT_RATE_LIMIT_MAX, 10),
  message: 'Too many Gmail sync or auth attempts. Please try again later.',
});
