import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import subscriptionRoutes from './routes/subscription.routes.js';
import gmailRoutes from './routes/gmail.routes.js';
import analyticsRoutes from './routes/analytics.routes.js';
import alertsRoutes from './routes/alerts.routes.js';
import attachUser from './middleware/attachUser.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import {
  apiRateLimiter,
  gmailRateLimiter,
  gmailStrictRateLimiter,
} from './middleware/rateLimiter.js';

function normalizeOrigin(origin) {
  return origin.trim().replace(/\/+$/, '');
}

export function getAllowedOrigins() {
  const raw = process.env.CLIENT_URL || '';
  if (!raw.trim()) {
    return [];
  }

  return raw
    .split(',')
    .map(normalizeOrigin)
    .filter(Boolean);
}

export function createCorsMiddleware() {
  return (req, res, next) => {
    const allowedOrigins = getAllowedOrigins();

    // Preserve permissive wildcard CORS when CLIENT_URL is not configured (e.g., baseline test env)
    if (allowedOrigins.length === 0) {
      return cors()(req, res, next);
    }

    return cors({
      origin: (origin, callback) => {
        if (!origin) {
          return callback(null, true);
        }

        if (allowedOrigins.includes(normalizeOrigin(origin))) {
          return callback(null, true);
        }

        const err = new Error('CORS policy: Origin not allowed');
        err.statusCode = 403;
        err.code = 'CORS_ORIGIN_DENIED';
        return callback(err);
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
    })(req, res, next);
  };
}

export function createApp({
  apiLimiter = apiRateLimiter,
  gmailLimiter = gmailRateLimiter,
  gmailStrictLimiter = gmailStrictRateLimiter,
} = {}) {
  const app = express();

  app.set('trust proxy', 1);

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    })
  );
  app.use(createCorsMiddleware());
  app.use(express.json({ limit: '100kb' }));
  app.use(attachUser);

  app.get('/', (_, res) => {
    res.send('SubSentry API running');
  });

  if (apiLimiter) {
    app.use('/api', apiLimiter);
  }

  if (gmailStrictLimiter) {
    app.use('/api/gmail/auth', gmailStrictLimiter);
    app.use('/api/gmail/emails', gmailStrictLimiter);
    app.use('/api/gmail/parse', gmailStrictLimiter);
    app.use('/api/gmail/save', gmailStrictLimiter);
    app.use('/api/gmail/sync', gmailStrictLimiter);
  }

  if (gmailLimiter) {
    app.use('/api/gmail', gmailLimiter);
  }

  app.use('/api/subscriptions', subscriptionRoutes);
  app.use('/api/gmail', gmailRoutes);
  app.use('/api/analytics', analyticsRoutes);
  app.use('/api/alerts', alertsRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

const app = createApp();

export default app;
