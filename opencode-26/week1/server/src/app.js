import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import subscriptionRoutes from './routes/subscription.routes.js';
import gmailRoutes from './routes/gmail.routes.js';
import analyticsRoutes from './routes/analytics.routes.js';
import alertsRoutes from './routes/alerts.routes.js';
import attachUser from './middleware/attachUser.js';
import { AppError, errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { createRateLimiters } from './middleware/rateLimiter.js';

export function parseAllowedOrigins(rawClientUrl = process.env.CLIENT_URL) {
  if (typeof rawClientUrl !== 'string' || !rawClientUrl.trim()) {
    return [];
  }

  const origins = new Set();
  for (const part of rawClientUrl.split(',')) {
    const trimmed = part.trim().replace(/\/+$/, '');
    if (!trimmed) continue;

    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        origins.add(parsed.origin);
      }
    } catch {
      // Ignore malformed origin strings cleanly rather than crashing requests
    }
  }

  return Array.from(origins);
}

export function getPrimaryClientUrl(rawClientUrl = process.env.CLIENT_URL) {
  const allowed = parseAllowedOrigins(rawClientUrl);
  return allowed[0] || 'http://localhost:3000';
}

function parseTrustProxy(raw = process.env.TRUST_PROXY) {
  if (raw === undefined || raw === null || raw === '') return false;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  const hops = Number.parseInt(String(raw), 10);
  return Number.isFinite(hops) && hops >= 0 ? hops : raw;
}

function buildCorsMiddleware({ clientUrl, nodeEnv } = {}) {
  return (req, res, next) => {
    const configuredRaw = clientUrl !== undefined ? clientUrl : process.env.CLIENT_URL;
    const isProd = (nodeEnv !== undefined ? nodeEnv : process.env.NODE_ENV) === 'production';
    const hasConfiguredOrigins = typeof configuredRaw === 'string' && configuredRaw.trim().length > 0;

    if (!hasConfiguredOrigins && !isProd) {
      return cors({ origin: '*' })(req, res, next);
    }

    const allowedOrigins = parseAllowedOrigins(configuredRaw);
    const corsHandler = cors({
      credentials: true,
      origin(origin, callback) {
        if (!origin) {
          return callback(null, true);
        }

        const normalizedOrigin = origin.trim().replace(/\/+$/, '');
        if (allowedOrigins.includes(normalizedOrigin)) {
          return callback(null, true);
        }

        return callback(new AppError('Origin not allowed by CORS policy', 403, 'CORS_ORIGIN_DENIED'));
      },
    });

    return corsHandler(req, res, next);
  };
}

export function createApp(options = {}) {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', options.trustProxy ?? parseTrustProxy());

  app.use(helmet());
  app.use(
    buildCorsMiddleware({
      clientUrl: options.clientUrl,
      nodeEnv: options.nodeEnv,
    })
  );
  app.use(express.json({ limit: options.jsonLimit || process.env.JSON_BODY_LIMIT || '1mb' }));
  app.use(attachUser);

  const { apiLimiter, gmailLimiter, gmailSensitiveLimiter } = createRateLimiters(options.rateLimit);

  app.use('/api/gmail/auth', gmailSensitiveLimiter);
  app.use('/api/gmail/sync', gmailSensitiveLimiter);
  app.use('/api/gmail/emails', gmailSensitiveLimiter);
  app.use('/api/gmail/parse', gmailSensitiveLimiter);
  app.use('/api/gmail/save', gmailSensitiveLimiter);
  app.use('/api/gmail', gmailLimiter);
  app.use('/api', apiLimiter);

  app.get('/', (_, res) => {
    res.send('SubSentry API running');
  });

  app.use('/api/subscriptions', subscriptionRoutes);
  app.use('/api/gmail', gmailRoutes);
  app.use('/api/analytics', analyticsRoutes);
  app.use('/api/alerts', alertsRoutes);

  if (typeof options.registerRoutes === 'function') {
    options.registerRoutes(app);
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

const app = createApp();
export default app;
