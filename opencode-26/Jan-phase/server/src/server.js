import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import app, { logEvent } from './app.js';
// connectDB is imported lazily in startServer: db.js throws without MONGO_URI.
import { validateEncryptionConfig } from './config/gmail.config.js';
import { startRenewalAlertJob, stopRenewalAlertJob } from './jobs/renewalAlertJob.js';

const PORT = process.env.PORT || 5000;

export const validateStartupConfig = () => {
  const skipValidation =
    process.env.NODE_ENV === 'test' && process.env.SKIP_STARTUP_KEY_VALIDATION === 'true';
  if (skipValidation) {
    return;
  }
  validateEncryptionConfig();
};

let httpServer = null;
let shutdownPromise = null;

export function shutdownServer(signal = 'SIGTERM', deps = {}) {
  if (shutdownPromise) return shutdownPromise;
  const {
    server = httpServer,
    stopJob = stopRenewalAlertJob,
    disconnect = () => mongoose.disconnect(),
    timeoutMs = Number(process.env.SHUTDOWN_TIMEOUT_MS) || 10000,
  } = deps;

  shutdownPromise = (async () => {
    logEvent('info', 'shutdown_started', { signal });
    stopJob();
    if (server) {
      await new Promise((resolve) => {
        const force = setTimeout(() => {
          logEvent('error', 'shutdown_forced', { signal, timeoutMs });
          server.closeAllConnections?.();
          resolve();
        }, timeoutMs);
        force.unref?.();
        server.close(() => {
          clearTimeout(force);
          resolve();
        });
        server.closeIdleConnections?.();
      });
    }
    await disconnect();
    logEvent('info', 'shutdown_complete', { signal });
  })();
  return shutdownPromise;
}

function registerSignalHandlers() {
  let received = false;
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      if (received) {
        // Force exit on repeated signal
        process.exit(1);
      }
      received = true;
      shutdownServer(signal)
        .then(() => process.exit(0))
        .catch((error) => {
          logEvent('error', 'shutdown_failed', { signal, error: error.name });
          process.exit(1);
        });
    });
  }
}

export async function startServer() {
  validateStartupConfig();
  const { connectDB } = await import('./config/db.js');
  await connectDB();
  httpServer = app.listen(PORT, () => {
    logEvent('info', 'server_listening', { port: Number(PORT) });
  });
  startRenewalAlertJob();
  registerSignalHandlers();
  return httpServer;
}

// Auto-start only when run directly
const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMainModule) {
  startServer().catch((err) => {
    logEvent('error', 'startup_failed', { error: err.name, message: err.message });
    process.exit(1);
  });
}
