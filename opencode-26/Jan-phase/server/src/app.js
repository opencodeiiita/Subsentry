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

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/** Accept a safe caller-supplied request id, otherwise generate a fresh one. */
export function resolveRequestId(incomingId) {
  if (typeof incomingId === 'string') {
    const candidate = incomingId.trim();
    if (REQUEST_ID_PATTERN.test(candidate)) return candidate;
  }
  return randomUUID();
}

/**
 * Attach an X-Request-Id to every request/response and emit one structured
 * JSON log line per completed request. Never log headers, bodies or query
 * strings, because they can contain tokens or personal data.
 */
export function requestContext(req, res, next) {
  const requestId = resolveRequestId(req.get('x-request-id'));
  req.id = requestId;
  res.locals.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);

  const startedAt = process.hrtime.bigint();
  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    console.log(
      JSON.stringify({
        level: 'info',
        msg: 'request completed',
        requestId,
        method: req.method,
        path: req.route?.path || req.path,
        statusCode: res.statusCode,
        durationMs: Math.round(durationMs * 1000) / 1000,
      })
    );
  });

  next();
}

export function createApp() {
  const app = express();

  app.set('trust proxy', 1);
  app.locals.clientUrl = allowedOrigins()[0] || 'http://localhost:3000';

  app.use(requestContext);
  app.use(helmet());
  app.use(cors(corsOptions));
  app.use(express.json({ limit: '1mb' }));
  app.use(attachUser);

  app.get('/', (_, res) => {
    res.send('SubSentry API running');
  });

  // Liveness: deliberately synchronous and database-free so probes cannot hang.
  app.get('/health', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      uptime: Number(process.uptime().toFixed(3)),
    });
  });

  // Readiness: only reports whether Mongoose already has an active connection.
  app.get('/ready', (_req, res) => {
    const isReady = mongoose.connection.readyState === 1;
    res.status(isReady ? 200 : 503).json({
      status: isReady ? 'ready' : 'not_ready',
      database: isReady ? 'connected' : 'disconnected',
    });
  });

  app.use('/api', apiLimiter);
  app.use(['/api/gmail/auth', '/api/gmail/callback'], gmailAuthLimiter);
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
