import crypto from 'node:crypto';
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

const REQUEST_ID_PATTERN = /^[\x21-\x7e]{1,128}$/;

const MONGO_READY_STATES = {
  0: 'disconnected',
  1: 'connected',
  2: 'connecting',
  3: 'disconnecting',
};

export function logJson(level, payload) {
  const entry = JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    ...payload,
  });

  if (level === 'error') {
    console.error(entry);
  } else if (level === 'warn') {
    console.warn(entry);
  } else {
    console.log(entry);
  }
}

function resolveRequestId(rawHeader) {
  if (typeof rawHeader === 'string') {
    const trimmed = rawHeader.trim();
    if (REQUEST_ID_PATTERN.test(trimmed)) {
      return trimmed;
    }
  }
  return crypto.randomUUID();
}

function getSafePath(req) {
  const rawUrl = req.originalUrl || req.url || req.path || '/';
  const queryIndex = rawUrl.indexOf('?');
  return queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
}

function resolveErrorStatus(err) {
  if (err instanceof mongoose.Error.ValidationError || err instanceof mongoose.Error.CastError) {
    return 400;
  }
  if (err?.type === 'entity.parse.failed') {
    return 400;
  }
  if (err?.type === 'entity.too.large') {
    return 413;
  }
  if (err?.message === 'Not allowed by CORS') {
    return 403;
  }
  return Number.isInteger(err?.status) && err.status >= 400 && err.status < 600
    ? err.status
    : 500;
}

function requestContextAndLogger(req, res, next) {
  const requestId = resolveRequestId(req.get('x-request-id'));
  const path = getSafePath(req);
  const startNs = process.hrtime.bigint();

  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);

  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
    const statusCode = res.statusCode;
    const level = statusCode >= 500 ? 'error' : statusCode >= 400 ? 'warn' : 'info';

    logJson(level, {
      event: 'http_request',
      requestId,
      method: req.method,
      path,
      statusCode,
      durationMs: Math.round(durationMs * 100) / 100,
    });
  });

  next();
}

function structuredErrorLogger(err, req, res, next) {
  const statusCode = resolveErrorStatus(err);

  if (statusCode >= 500) {
    logJson('error', {
      event: 'http_error',
      requestId: req.requestId,
      method: req.method,
      path: getSafePath(req),
      statusCode,
      errorName: err?.name || 'Error',
      errorMessage: err?.message || 'Unexpected error',
    });
  }

  next(err);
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
  app.locals.isShuttingDown = false;

  app.use(requestContextAndLogger);
  app.use(helmet());
  app.use(cors(corsOptions));
  app.use(express.json({ limit: '1mb' }));

  app.get('/', (_, res) => {
    res.send('SubSentry API running');
  });

  app.get('/health', (_, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      status: 'ok',
      uptime: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/ready', (_, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const readyState = mongoose.connection.readyState;
    const dbState = MONGO_READY_STATES[readyState] || 'unknown';
    const timestamp = new Date().toISOString();

    if (app.locals.isShuttingDown) {
      return res.status(503).json({
        status: 'shutting_down',
        db: dbState,
        timestamp,
      });
    }

    if (readyState === 1) {
      return res.status(200).json({
        status: 'ready',
        db: dbState,
        timestamp,
      });
    }

    return res.status(503).json({
      status: 'not_ready',
      db: dbState,
      timestamp,
    });
  });

  app.use(attachUser);

  app.use('/api', apiLimiter);
  app.use(['/api/gmail/auth', '/api/gmail/callback'], gmailAuthLimiter);
  app.use(['/api/gmail/emails', '/api/gmail/sync', '/api/gmail/parse', '/api/gmail/save'], gmailScanLimiter);

  app.use('/api/subscriptions', forwardAsyncErrors(subscriptionRoutes));
  app.use('/api/gmail', forwardAsyncErrors(gmailRoutes));
  app.use('/api/analytics', forwardAsyncErrors(analyticsRoutes));
  app.use('/api/alerts', forwardAsyncErrors(alertsRoutes));

  app.use(notFoundHandler);
  app.use(structuredErrorLogger);
  app.use(errorHandler);

  return app;
}

export default createApp();
