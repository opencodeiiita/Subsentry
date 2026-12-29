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

export function logEvent(level, event, fields = {}) {
  const line = JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    event,
    ...fields,
  });
  if (level === 'error') console.error(line);
  else console.log(line);
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

function requestContext(req, res, next) {
  const incoming = req.get('x-request-id');
  req.id = incoming && REQUEST_ID_PATTERN.test(incoming) ? incoming : randomUUID();
  res.set('x-request-id', req.id);
  const startedAt = process.hrtime.bigint();
  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    logEvent(res.statusCode >= 500 ? 'error' : 'info', 'http_request', {
      requestId: req.id,
      method: req.method,
      path: req.path,
      status: res.statusCode,
      durationMs: Math.round(durationMs * 100) / 100,
    });
  });
  next();
}

function healthHandler(req, res) {
  res.status(200).json({
    status: 'ok',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  });
}

async function readinessHandler(req, res) {
  const timeoutMs = Number(process.env.READY_TIMEOUT_MS) || 2000;
  if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
    return res.status(503).json({ status: 'not_ready', database: 'disconnected' });
  }
  let timer;
  try {
    await Promise.race([
      mongoose.connection.db.admin().ping(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('database ping timed out')), timeoutMs);
      }),
    ]);
    return res.status(200).json({ status: 'ready', database: 'connected' });
  } catch (error) {
    logEvent('error', 'readiness_check_failed', {
      requestId: req.id,
      error: error.message,
    });
    return res.status(503).json({ status: 'not_ready', database: 'disconnected' });
  } finally {
    clearTimeout(timer);
  }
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
  exposedHeaders: ['Retry-After', 'x-request-id'],
};

export function createApp() {
  const app = express();

  app.set('trust proxy', 1);
  app.locals.clientUrl = allowedOrigins()[0] || 'http://localhost:3000';

  app.use(requestContext);
  app.use(helmet());
  app.use(cors(corsOptions));
  app.use(express.json({ limit: '1mb' }));

  // Mount probes before auth and rate limiters
  app.get('/health', healthHandler);
  app.get('/ready', readinessHandler);

  app.use(attachUser);

  app.get('/', (_, res) => {
    res.send('SubSentry API running');
  });

  app.use('/api', apiLimiter);
  app.use(
    [
      '/api/gmail/auth',
      '/api/gmail/callback',
    ],
    gmailAuthLimiter,
  );
  app.use(['/api/gmail/emails', '/api/gmail/sync', '/api/gmail/parse', '/api/gmail/save'], gmailScanLimiter);

  app.use('/api/subscriptions', forwardAsyncErrors(subscriptionRoutes));
  app.use('/api/gmail', forwardAsyncErrors(gmailRoutes));
  app.use('/api/analytics', forwardAsyncErrors(analyticsRoutes));
  app.use('/api/alerts', forwardAsyncErrors(alertsRoutes));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

export default createApp();
