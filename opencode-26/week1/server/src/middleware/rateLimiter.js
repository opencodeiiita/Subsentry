import { ipKeyGenerator, rateLimit } from 'express-rate-limit';

const MINUTE = 60 * 1000;

// Limits are read on every request, so they can be tuned with env vars without a restart in tests.
const limitFrom = (envName, fallback) => () => {
  const value = Number.parseInt(process.env[envName], 10);
  return Number.isInteger(value) && value > 0 ? value : fallback;
};

// Test suites hit the same routes many times; only enforce limits there when a test asks for it.
const skipInTests = () =>
  process.env.NODE_ENV === 'test' && process.env.RATE_LIMIT_IN_TESTS !== 'true';

const createLimiter = ({ windowMs, limit, message }) =>
  rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: skipInTests,
    // Limit signed-in users per account and everyone else per IP.
    keyGenerator: (req) => (req.user?.id ? `user:${req.user.id}` : `ip:${ipKeyGenerator(req.ip ?? '')}`),
    handler: (_req, res, _next, options) => {
      res.status(options.statusCode).json({
        success: false,
        error: { code: 'RATE_LIMITED', message },
      });
    },
  });

/** Every /api route: generous, just stops runaway clients. */
export const apiLimiter = createLimiter({
  windowMs: 15 * MINUTE,
  limit: limitFrom('RATE_LIMIT_API_MAX', 300),
  message: 'Too many requests. Please try again in a few minutes.',
});

/** Gmail connect flow (/auth, /callback): stops OAuth spam. */
export const gmailAuthLimiter = createLimiter({
  windowMs: 15 * MINUTE,
  limit: limitFrom('RATE_LIMIT_GMAIL_AUTH_MAX', 10),
  message: 'Too many Gmail connection attempts. Please wait before trying again.',
});

/** Gmail scans and saves (/emails, /sync, /parse, /save): each one calls Google and does heavy work. */
export const gmailScanLimiter = createLimiter({
  windowMs: 15 * MINUTE,
  limit: limitFrom('RATE_LIMIT_GMAIL_SCAN_MAX', 20),
  message: 'Too many Gmail scans. Please wait a few minutes before syncing again.',
});
