import 'express-async-errors';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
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
};

function clientOrigins() {
  const configured = process.env.CLIENT_URL?.trim();
  if (!configured) {
    return process.env.NODE_ENV === 'production' ? [] : ['http://localhost:3000'];
  }

app.set('trust proxy', 1);
app.use(helmet());
app.use(cors(corsOptions));
app.use(express.json({ limit: '1mb' }));
app.use(attachUser);

  if (!urls.length) throw new Error('CLIENT_URL must include at least one origin');
  return urls.map((url) => {
    const { protocol, origin, username, password, pathname, search, hash } = new URL(url);
    if (!['http:', 'https:'].includes(protocol) || url.includes('*') ||
        username || password || pathname !== '/' || search || hash) {
      throw new Error('CLIENT_URL must contain HTTP or HTTPS origins');
    }
    return origin;
  });
}

app.use('/api', apiLimiter);
app.use(['/api/gmail/auth', '/api/gmail/callback'], gmailAuthLimiter);
app.use(['/api/gmail/emails', '/api/gmail/parse', '/api/gmail/save'], gmailScanLimiter);

app.use('/api/subscriptions', forwardAsyncErrors(subscriptionRoutes));
app.use('/api/gmail', forwardAsyncErrors(gmailRoutes));
app.use('/api/analytics', forwardAsyncErrors(analyticsRoutes));
app.use('/api/alerts', forwardAsyncErrors(alertsRoutes));

app.use(notFoundHandler);
app.use(errorHandler);

  app.use(helmet());
  app.use(cors({
    origin(origin, callback) {
      // Non-browser requests and OAuth redirects may have no Origin header.
      if (origin === undefined) return callback(null, false);
      if (origins.includes(origin)) return callback(null, true);
      callback(Object.assign(new Error('Origin not allowed'), { status: 403 }));
    },
  }));

  app.use('/api', createRateLimiter('API_RATE_LIMIT_MAX', 100));
  app.use('/api/gmail', createRateLimiter('GMAIL_RATE_LIMIT_MAX', 10));
  app.use(express.json());
  app.use(attachUser);

  app.get('/', (_, res) => {
    res.send('SubSentry API running');
  });

  app.use('/api/subscriptions', subscriptionRoutes);
  app.use('/api/gmail', gmailRoutes);
  app.use('/api/analytics', analyticsRoutes);
  app.use('/api/alerts', alertsRoutes);
  app.use(errorHandler);

  return app;
}

export default createApp();
