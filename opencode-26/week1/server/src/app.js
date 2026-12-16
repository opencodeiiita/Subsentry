import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import subscriptionRoutes from './routes/subscription.routes.js';
import gmailRoutes from './routes/gmail.routes.js';
import analyticsRoutes from './routes/analytics.routes.js';
import alertsRoutes from './routes/alerts.routes.js';
import attachUser from './middleware/attachUser.js';
import { getClientOrigins } from './config/clientOrigins.js';
import { errorHandler, HttpError, notFoundHandler } from './middleware/errorHandler.js';
import { createApiLimiter, createGmailLimiter } from './middleware/rateLimiter.js';

const app = express();

// Behind a proxy every request has the proxy's IP, so all visitors would share one limit.
// Only trust as many proxies as there really are, or clients can fake their address.
const trustedProxies = Number(process.env.TRUST_PROXY_HOPS);
if (Number.isInteger(trustedProxies) && trustedProxies > 0) {
  app.set('trust proxy', trustedProxies);
}

const allowedOrigins = getClientOrigins();
const allowAnyOrigin = allowedOrigins.length === 0 && process.env.NODE_ENV !== 'production';
if (allowedOrigins.length === 0 && process.env.NODE_ENV === 'production') {
  console.warn('[CORS] CLIENT_URL is not set, so every browser origin is rejected.');
}

app.use(helmet());
app.use(
  cors({
    origin: allowAnyOrigin
      ? '*'
      : (origin, callback) => {
          // No Origin header: server-to-server calls, health checks and the Google OAuth redirect.
          if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
          return callback(new HttpError(403, 'Origin not allowed'));
        },
    exposedHeaders: ['RateLimit', 'RateLimit-Policy', 'Retry-After'],
  })
);
app.use(express.json());
app.use(attachUser);

app.get('/', (_, res) => {
  res.send('SubSentry API running');
});

// After CORS, so the browser can read a 429, and after attachUser, so users are counted separately.
app.use('/api', createApiLimiter());
app.use(
  ['/api/gmail/auth', '/api/gmail/emails', '/api/gmail/parse', '/api/gmail/save', '/api/gmail/sync'],
  createGmailLimiter()
);

app.use('/api/subscriptions', subscriptionRoutes);
app.use('/api/gmail', gmailRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/alerts', alertsRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
