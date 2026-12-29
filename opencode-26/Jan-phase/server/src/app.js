import { randomUUID } from 'node:crypto';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import mongoose from 'mongoose';
import subscriptionRoutes from './routes/subscription.routes.js';
import gmailRoutes from './routes/gmail.routes.js';
import analyticsRoutes from './routes/analytics.routes.js';
import alertsRoutes from './routes/alerts.routes.js';
import attachUser from './middleware/attachUser.js';
import { errorHandler, forwardAsyncErrors, notFoundHandler } from './middleware/errorHandler.js';
import { apiLimiter, gmailAuthLimiter, gmailScanLimiter } from './middleware/rateLimiter.js';

const READY_STATE_LABELS = { 0: 'disconnected', 1: 'connected', 2: 'connecting', 3: 'disconnecting' };

export function requestContextLogger(req, res, next) {
  const incomingId = req.get('x-request-id');
  const requestId =
    typeof incomingId === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(incomingId.trim())
      ? incomingId.trim()
      : randomUUID();
  const startedAt = Date.now();

  req.id = requestId;
  res.setHeader('X-Request-Id', requestId);

  res.on('finish', () => {
    const statusCode = res.statusCode;
    const entry = {
      timestamp: new Date().toISOString(),
      level: statusCode >= 500 ? 'error' : statusCode >= 400 ? 'warn' : 'info',
      requestId,
      method: req.method,
      path: (req.originalUrl || req.path || '/').split('?')[0],
      statusCode,
      durationMs: Date.now() - startedAt,
    };
    if (res.locals.requestError) {
      entry.error = res.locals.requestError;
    }
    const logFn = statusCode >= 500 ? console.error : console.log;
    logFn(JSON.stringify(entry));
  });

  next();
}

/** CLIENT_URL may list several origins, comma-separated (e.g. local + staging). */
const allowedOrigins = () =>
  (process.env.CLIENT_URL || '')
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);

const corsOptions = {
  origin(origin, callback) {
    const allowed = allowedOrigins();

    // Not configured: open in development, closed to browsers in production.
    if (allowed.length === 0) {
      return callback(null, process.env.NODE_ENV === 'production' ? false : '*');
    }
    // Server-to-server calls and curl send no Origin header.
    if (!origin || allowed.includes(origin)) {
      return callback(null, origin || false);
    }
    return callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
  exposedHeaders: ['Retry-After', 'X-Request-Id'],
};

export function createApp() {
  const app = express();

  app.set('trust proxy', 1);
  app.locals.clientUrl = allowedOrigins()[0] || 'http://localhost:3000';

  app.use(requestContextLogger);
  app.use(helmet());
  app.use(cors(corsOptions));

  // Liveness and readiness probes stay outside auth/rate-limiting so orchestrators are never throttled.
  app.get('/', (_, res) => {
    res.send('SubSentry API running');
  });

  app.get('/health', (_, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'subsentry-api',
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/ready', (_, res) => {
    const readyState = mongoose.connection?.readyState ?? 0;
    const dbState = READY_STATE_LABELS[readyState] || 'disconnected';
    const isReady = readyState === 1;

    res.status(isReady ? 200 : 503).json({
      status: isReady ? 'ready' : 'not_ready',
      db: {
        state: dbState,
        readyState,
      },
      timestamp: new Date().toISOString(),
    });
  });

  app.use(express.json({ limit: '1mb' }));
  app.use(attachUser);

  app.use('/api', apiLimiter);
  app.use(['/api/gmail/auth', '/api/gmail/callback'], gmailAuthLimiter);
  app.use(['/api/gmail/emails', '/api/gmail/sync', '/api/gmail/parse', '/api/gmail/save'], gmailScanLimiter);

  app.use('/api/subscriptions', forwardAsyncErrors(subscriptionRoutes));
  app.use('/api/gmail', forwardAsyncErrors(gmailRoutes));
  app.use('/api/analytics', forwardAsyncErrors(analyticsRoutes));
  app.use('/api/alerts', forwardAsyncErrors(alertsRoutes));

  app.use(notFoundHandler);
  app.use((err, req, res, next) => {
    res.locals.requestError = {
      name: err?.name || 'Error',
      code: typeof err?.code === 'string' ? err.code : undefined,
    };
    return errorHandler(err, req, res, next);
  });

  return app;
}

export default createApp();
