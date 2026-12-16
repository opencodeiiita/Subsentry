import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { errorBody } from './errorHandler.js';

const WINDOW_MS = 15 * 60 * 1000;

const readLimit = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
};

// Off in tests unless asked for, so other suites are never locked out.
const isDisabled = () =>
  process.env.RATE_LIMIT_ENABLED === 'false' ||
  (process.env.NODE_ENV === 'test' && process.env.RATE_LIMIT_ENABLED !== 'true');

/**
 * Counts per signed-in user, or per IP address when there is no user.
 * shortcut: counts live in memory, so each server instance has its own.
 * Add a shared store (e.g. Redis) before running more than one.
 */
export const createRateLimiter = ({ limit, windowMs = WINDOW_MS, message }) =>
  rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: isDisabled,
    keyGenerator: (req) => (req.user?.id ? `user:${req.user.id}` : `ip:${ipKeyGenerator(req.ip)}`),
    handler: (req, res) => {
      const retryAfter = Math.max(1, Math.ceil((req.rateLimit.resetTime - Date.now()) / 1000));
      res.status(429).json(errorBody(message, { retryAfter }));
    },
  });

/** Every /api route. */
export const createApiLimiter = () =>
  createRateLimiter({
    limit: readLimit('RATE_LIMIT_API_MAX', 300),
    message: 'Too many requests. Please try again in a few minutes.',
  });

/** Gmail routes that start OAuth, call Google or write scan results. */
export const createGmailLimiter = () =>
  createRateLimiter({
    limit: readLimit('RATE_LIMIT_GMAIL_MAX', 30),
    message: 'Too many Gmail requests. Please wait a few minutes before scanning again.',
  });
