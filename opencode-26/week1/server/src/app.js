import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import subscriptionRoutes from './routes/subscription.routes.js';
import gmailRoutes from './routes/gmail.routes.js';
import analyticsRoutes from './routes/analytics.routes.js';
import alertsRoutes from './routes/alerts.routes.js';
import attachUser from './middleware/attachUser.js';
import {
  AppError,
  errorHandler,
  notFoundHandler,
} from './middleware/errorHandler.js';
import { createApiRateLimiters } from './middleware/rateLimiter.js';

const DEFAULT_DEV_ORIGINS = ['http://localhost:3000'];

export const parseAllowedOrigins = (rawClientUrl = process.env.CLIENT_URL) => {
  if (!rawClientUrl || typeof rawClientUrl !== 'string') {
    return [];
  }

  return rawClientUrl
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);
};

export const createCorsOptionsDelegate = (explicitOrigins) => (req, callback) => {
  const configuredOrigins = Array.isArray(explicitOrigins)
    ? explicitOrigins.map((origin) => origin.trim().replace(/\/+$/, '')).filter(Boolean)
    : parseAllowedOrigins(process.env.CLIENT_URL);

  const requestOrigin = req.header('Origin');

  // If CLIENT_URL is not configured:
  // - In test mode, keep wildcard '*' for baseline smoke tests when no explicit origins are set
  // - In production, fail closed (reject cross-origin browser requests)
  // - In local development, default to http://localhost:3000
  if (configuredOrigins.length === 0) {
    if (process.env.NODE_ENV === 'test') {
      return callback(null, { origin: '*' });
    }

    if (process.env.NODE_ENV === 'production') {
      if (!requestOrigin) {
        return callback(null, { origin: false });
      }
      return callback(
        new AppError('Origin is not allowed by CORS policy', 403, 'CORS_NOT_ALLOWED')
      );
    }

    if (!requestOrigin) {
      return callback(null, { origin: false });
    }

    const normalizedOrigin = requestOrigin.trim().replace(/\/+$/, '');
    if (DEFAULT_DEV_ORIGINS.includes(normalizedOrigin)) {
      return callback(null, { origin: true, credentials: true });
    }

    return callback(
      new AppError('Origin is not allowed by CORS policy', 403, 'CORS_NOT_ALLOWED')
    );
  }

  // Allow non-browser / same-origin requests with no Origin header
  if (!requestOrigin) {
    return callback(null, { origin: false });
  }

  const normalizedOrigin = requestOrigin.trim().replace(/\/+$/, '');
  if (configuredOrigins.includes(normalizedOrigin)) {
    return callback(null, { origin: true, credentials: true });
  }

  return callback(
    new AppError('Origin is not allowed by CORS policy', 403, 'CORS_NOT_ALLOWED')
  );
};

export const createApp = ({
  allowedOrigins,
  rateLimits,
  registerExtraRoutes,
} = {}) => {
  const app = express();

  if (process.env.TRUST_PROXY) {
    const hops = Number.parseInt(process.env.TRUST_PROXY, 10);
    app.set('trust proxy', Number.isFinite(hops) && hops >= 0 ? hops : 1);
  }

  app.use(helmet());
  app.use(cors(createCorsOptionsDelegate(allowedOrigins)));
  app.use(express.json({ limit: process.env.JSON_BODY_LIMIT || '1mb' }));
  app.use(attachUser);

  const {
    apiRateLimiter,
    gmailRateLimiter,
    gmailStrictRateLimiter,
  } = createApiRateLimiters(rateLimits);

  app.get('/', (_, res) => {
    res.send('SubSentry API running');
  });

  app.use('/api', apiRateLimiter);
  app.use(
    [
      '/api/gmail/auth',
      '/api/gmail/callback',
      '/api/gmail/sync',
      '/api/gmail/save',
      '/api/gmail/parse',
    ],
    gmailStrictRateLimiter
  );
  app.use('/api/gmail', gmailRateLimiter);

  app.use('/api/subscriptions', subscriptionRoutes);
  app.use('/api/gmail', gmailRoutes);
  app.use('/api/analytics', analyticsRoutes);
  app.use('/api/alerts', alertsRoutes);

  if (typeof registerExtraRoutes === 'function') {
    registerExtraRoutes(app);
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
};

const app = createApp();

export default app;     