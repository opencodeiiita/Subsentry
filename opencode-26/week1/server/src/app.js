import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import subscriptionRoutes from './routes/subscription.routes.js';
import gmailRoutes from './routes/gmail.routes.js';
import analyticsRoutes from './routes/analytics.routes.js';
import alertsRoutes from './routes/alerts.routes.js';
import attachUser from './middleware/attachUser.js';
import { AppError, errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import {
  generalApiLimiter,
  gmailLimiter,
  gmailSensitiveLimiter,
} from './middleware/rateLimiter.js';

export const parseAllowedOrigins = (rawClientUrl = process.env.CLIENT_URL) => {
  if (!rawClientUrl || typeof rawClientUrl !== 'string') {
    return [];
  }

  return rawClientUrl
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);
};

export const buildCorsOptions = (rawClientUrl) => ({
  origin: (requestOrigin, callback) => {
    const allowedOrigins = parseAllowedOrigins(
      rawClientUrl !== undefined ? rawClientUrl : process.env.CLIENT_URL
    );

    // No CLIENT_URL configured: fail closed in production, preserve wildcard in dev/test
    if (allowedOrigins.length === 0) {
      if (process.env.NODE_ENV === 'production') {
        if (!requestOrigin) {
          return callback(null, true);
        }
        return callback(
          new AppError('Origin not allowed by CORS policy', {
            statusCode: 403,
            code: 'CORS_ORIGIN_DENIED',
          })
        );
      }
      return callback(null, '*');
    }

    // Allow non-browser / same-origin requests without an Origin header
    if (!requestOrigin) {
      return callback(null, true);
    }

    const normalizedOrigin = requestOrigin.trim().replace(/\/+$/, '');
    if (allowedOrigins.includes(normalizedOrigin)) {
      return callback(null, true);
    }

    return callback(
      new AppError('Origin not allowed by CORS policy', {
        statusCode: 403,
        code: 'CORS_ORIGIN_DENIED',
      })
    );
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-user-id'],
  optionsSuccessStatus: 204,
});

export const createApp = ({
  generalLimiter = generalApiLimiter,
  gmailApiLimiter = gmailLimiter,
  gmailStrictLimiter = gmailSensitiveLimiter,
  extraRoutes,
} = {}) => {
  const app = express();

  app.disable('x-powered-by');
  app.use(helmet());
  app.use(cors(buildCorsOptions()));
  app.use(express.json({ limit: process.env.JSON_BODY_LIMIT || '1mb' }));
  app.use(attachUser);

  app.get('/', (_, res) => {
    res.send('SubSentry API running');
  });

  app.use('/api', generalLimiter);
  app.use(
    ['/api/gmail/auth', '/api/gmail/sync', '/api/gmail/parse', '/api/gmail/save'],
    gmailStrictLimiter
  );
  app.use('/api/gmail', gmailApiLimiter);

  app.use('/api/subscriptions', subscriptionRoutes);
  app.use('/api/gmail', gmailRoutes);
  app.use('/api/analytics', analyticsRoutes);
  app.use('/api/alerts', alertsRoutes);

  if (typeof extraRoutes === 'function') {
    extraRoutes(app);
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
};

const app = createApp();

export default app;
