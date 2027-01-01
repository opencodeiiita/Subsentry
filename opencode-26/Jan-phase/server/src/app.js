import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import mongoose from 'mongoose';
import subscriptionRoutes from './routes/subscription.routes.js';
import gmailRoutes from './routes/gmail.routes.js';
import analyticsRoutes from './routes/analytics.routes.js';
import alertsRoutes from './routes/alerts.routes.js';
import accountRoutes from './routes/account.routes.js';
import preferencesRoutes from './routes/preferences.routes.js';
import attachUser from './middleware/attachUser.js';
import { errorHandler, forwardAsyncErrors, notFoundHandler } from './middleware/errorHandler.js';
import { apiLimiter, gmailAuthLimiter, gmailScanLimiter } from './middleware/rateLimiter.js';

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const CONTROL_CHARS_PATTERN = /[\x00-\x1f\x7f]/g;
const MONGO_URI_CREDS_PATTERN = /mongodb(?:\+srv)?:\/\/[^/\s]+@/gi;
const BEARER_TOKEN_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const SECRET_PARAM_PATTERN =
  /([?&](?:token|access_token|refresh_token|code|secret|password|api_key|apikey)=)[^&\s]+/gi;

const MONGO_READY_STATES = {
  0: 'disconnected',
  1: 'connected',
  2: 'connecting',
  3: 'disconnecting',
};

const requestContextStorage = new AsyncLocalStorage();

/** Return the active correlation ID for the current async execution context, if any. */
export function getRequestId() {
  return requestContextStorage.getStore()?.requestId ?? null;
}

function sanitizeLogText(value, maxLen = 240) {
  if (value === null || value === undefined) return '';
  const cleaned = String(value)
    .replace(CONTROL_CHARS_PATTERN, ' ')
    .replace(MONGO_URI_CREDS_PATTERN, 'mongodb://[REDACTED]@')
    .replace(BEARER_TOKEN_PATTERN, 'Bearer [REDACTED]')
    .replace(SECRET_PARAM_PATTERN, '$1[REDACTED]')
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}...` : cleaned;
}

function getSafePath(req) {
  const raw = req?.originalUrl || req?.url || req?.path || '/';
  const withoutQuery = String(raw).split('?')[0].split('#')[0];
  return sanitizeLogText(withoutQuery || '/', 512) || '/';
}

function resolveRequestId(rawHeader) {
  if (typeof rawHeader === 'string') {
    const trimmed = rawHeader.trim();
    if (REQUEST_ID_PATTERN.test(trimmed)) {
      return trimmed;
    }
  }
  return randomUUID();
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

/** Emit a single-line structured JSON log without leaking sensitive request metadata. */
export function logJson(level, payload = {}) {
  const activeRequestId = getRequestId();
  let outputLevel = level;
  let line;

  try {
    const entry = {
      timestamp: new Date().toISOString(),
      level,
      ...(activeRequestId && !payload.requestId ? { requestId: activeRequestId } : {}),
      ...payload,
    };
    line = JSON.stringify(entry);
  } catch (err) {
    outputLevel = 'error';
    line = JSON.stringify({
      timestamp: new Date().toISOString(),
      level: 'error',
      event: 'logger_serialization_error',
      errorMessage: sanitizeLogText(err?.message || 'Unable to serialize log entry'),
    });
  }

  if (outputLevel === 'error') {
    console.error(line);
  } else if (outputLevel === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export function requestContextLogger(req, res, next) {
  const requestId = resolveRequestId(req.get('x-request-id'));
  const path = getSafePath(req);
  const startNs = process.hrtime.bigint();
  let logged = false;

  req.requestId = requestId;
  req.id = requestId;
  res.setHeader('X-Request-Id', requestId);

  const emitRequestLog = (aborted = false) => {
    if (logged) return;
    logged = true;

    const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
    const statusCode = aborted && !res.headersSent ? 499 : res.statusCode;
    const level = statusCode >= 500 ? 'error' : statusCode >= 400 ? 'warn' : 'info';

    const logPayload = {
      event: 'http_request',
      requestId,
      method: sanitizeLogText(req.method || 'UNKNOWN', 16),
      path,
      statusCode,
      durationMs: Math.round(elapsedMs * 100) / 100,
    };

    if (aborted) {
      logPayload.aborted = true;
    }
    if (res.locals?.requestError) {
      logPayload.error = res.locals.requestError;
    }

    requestContextStorage.run({ requestId }, () => {
      logJson(level, logPayload);
    });
  };

  res.once('finish', () => emitRequestLog(false));
  res.once('close', () => {
    if (!res.writableFinished) {
      emitRequestLog(true);
    }
  });

  requestContextStorage.run({ requestId }, () => next());
}

export function captureRequestError(err, req, res, next) {
  const statusCode = resolveErrorStatus(err);

  if (!res.headersSent && req.requestId) {
    res.setHeader('X-Request-Id', req.requestId);
  }

  if (statusCode >= 500) {
    res.locals.requestError = {
      name: sanitizeLogText(err?.name || 'Error', 64) || 'Error',
      ...(typeof err?.code === 'string' && err.code
        ? { code: sanitizeLogText(err.code, 64) }
        : {}),
      message: sanitizeLogText(err?.message || 'Unexpected error', 240) || 'Unexpected error',
    };
  }

  return errorHandler(err, req, res, next);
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

  app.use(requestContextLogger);
  app.use(helmet());
  app.use(cors(corsOptions));

  // Keep liveness and readiness outside auth, body parsing, and rate limiters.
  app.get('/', (_, res) => {
    res.send('SubSentry API running');
  });

  app.get('/health', (_, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      status: 'ok',
      service: 'subsentry-api',
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/ready', (_, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const readyState = mongoose.connection?.readyState ?? 0;
    const dbState = MONGO_READY_STATES[readyState] || 'unknown';
    const timestamp = new Date().toISOString();

    if (app.locals.isShuttingDown) {
      return res.status(503).json({
        status: 'shutting_down',
        db: { readyState, state: dbState },
        timestamp,
      });
    }

    if (readyState === 1) {
      return res.status(200).json({
        status: 'ready',
        db: { readyState: 1, state: 'connected' },
        timestamp,
      });
    }

    return res.status(503).json({
      status: 'not_ready',
      db: { readyState, state: dbState },
      timestamp,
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
  app.use('/api/account', forwardAsyncErrors(accountRoutes));
  app.use('/api/preferences', forwardAsyncErrors(preferencesRoutes));

  app.use(notFoundHandler);
  app.use(captureRequestError);

  return app;
}

export default createApp();
