import 'express-async-errors';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import subscriptionRoutes from './routes/subscription.routes.js';
import gmailRoutes from './routes/gmail.routes.js';
import analyticsRoutes from './routes/analytics.routes.js';
import alertsRoutes from './routes/alerts.routes.js';
import attachUser from './middleware/attachUser.js';
import { apiLimiter, gmailLimiter, gmailStrictLimiter } from './middleware/rateLimiter.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';

/**
 * CLIENT_URL may hold one origin or a comma-separated list
 * (e.g. local + staging). When it is not set, all origins are allowed
 * so local development and tests keep working.
 */
export const parseAllowedOrigins = (value = process.env.CLIENT_URL) =>
  (value || '')
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);

export const buildCorsOptions = (allowedOrigins = parseAllowedOrigins()) => {
  if (allowedOrigins.length === 0) {
    return { origin: '*' };
  }
  return {
    origin(origin, callback) {
      // Non-browser requests (curl, server-to-server, health checks) send no Origin.
      if (!origin) return callback(null, true);
      return callback(null, allowedOrigins.includes(origin.replace(/\/+$/, '')));
    },
    credentials: true,
  };
};

const app = express();

app.set('trust proxy', 1);
app.use(helmet());
app.use(cors(buildCorsOptions()));
app.use(express.json({ limit: '1mb' }));
app.use(attachUser);

app.get('/', (_, res) => {
  res.send('SubSentry API running');
});

app.use('/api', apiLimiter);
app.use('/api/gmail', gmailLimiter);
app.use(['/api/gmail/auth', '/api/gmail/sync', '/api/gmail/save'], gmailStrictLimiter);

app.use('/api/subscriptions', subscriptionRoutes);
app.use('/api/gmail', gmailRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/alerts', alertsRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
