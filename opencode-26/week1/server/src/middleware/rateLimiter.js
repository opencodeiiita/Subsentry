import { rateLimit } from 'express-rate-limit';

export function createRateLimiter(variable, defaultLimit) {
  const configured = process.env[variable]?.trim();
  const limit = configured ? Number(configured) : defaultLimit;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error(`${variable} must be a positive integer`);
  }

  // An explicit limit opts local runs into the same enforcement as production.
  const skip = !configured && ['test', 'development'].includes(process.env.NODE_ENV);
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit,
    skip: () => skip,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { success: false, error: 'Too many requests. Please try again later.' },
  });
}
