import { rateLimit } from 'express-rate-limit';

const DEFAULT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_GENERAL_MAX = 100;
const DEFAULT_GMAIL_MAX = 30;
const DEFAULT_GMAIL_SENSITIVE_MAX = 10;

export const parsePositiveInt = (rawValue, fallback) => {
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return fallback;
  }
  const parsed = Number.parseInt(String(rawValue), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

export const shouldSkipRateLimit = () =>
  process.env.NODE_ENV === 'test' && process.env.ENABLE_RATE_LIMIT_IN_TESTS !== 'true';

export const createRateLimiter = ({
  windowMs = DEFAULT_WINDOW_MS,
  max = DEFAULT_GENERAL_MAX,
  message = 'Too many requests, please try again later.',
  skipInTest = true,
  keyGenerator,
} = {}) => {
  const retryAfterSeconds = Math.max(1, Math.ceil(windowMs / 1000));

  return rateLimit({
    windowMs,
    limit: max,
    standardHeaders: true,
    legacyHeaders: false,
    skip: skipInTest ? () => shouldSkipRateLimit() : undefined,
    ...(keyGenerator ? { keyGenerator } : {}),
    handler: (_req, res) => {
      res.status(429).json({
        success: false,
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message,
          retryAfterSeconds,
        },
      });
    },
  });
};

export const generalApiLimiter = createRateLimiter({
  windowMs: parsePositiveInt(process.env.RATE_LIMIT_WINDOW_MS, DEFAULT_WINDOW_MS),
  max: parsePositiveInt(process.env.RATE_LIMIT_MAX, DEFAULT_GENERAL_MAX),
  message: 'Too many API requests, please try again later.',
});

export const gmailLimiter = createRateLimiter({
  windowMs: parsePositiveInt(process.env.GMAIL_RATE_LIMIT_WINDOW_MS, DEFAULT_WINDOW_MS),
  max: parsePositiveInt(process.env.GMAIL_RATE_LIMIT_MAX, DEFAULT_GMAIL_MAX),
  message: 'Too many Gmail API requests, please wait before trying again.',
});

export const gmailSensitiveLimiter = createRateLimiter({
  windowMs: parsePositiveInt(process.env.GMAIL_SENSITIVE_RATE_LIMIT_WINDOW_MS, DEFAULT_WINDOW_MS),
  max: parsePositiveInt(process.env.GMAIL_SENSITIVE_RATE_LIMIT_MAX, DEFAULT_GMAIL_SENSITIVE_MAX),
  message: 'Too many Gmail OAuth or sync requests, please wait before retrying.',
});
