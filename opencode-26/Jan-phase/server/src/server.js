import 'dotenv/config';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';

import app from './app.js';
import { validateEncryptionConfig } from './config/gmail.config.js';
import { startRenewalAlertScheduler, stopRenewalAlertScheduler } from './jobs/renewalAlertJob.js';

const PORT = process.env.PORT || 5000;
const SHUTDOWN_TIMEOUT_MS = Number(process.env.SHUTDOWN_TIMEOUT_MS) || 10000;

export const validateStartupConfig = () => {
  const skipValidation =
    process.env.NODE_ENV === 'test' &&
    process.env.SKIP_STARTUP_KEY_VALIDATION === 'true';

  if (skipValidation) {
    return;
  }

  validateEncryptionConfig();
};

export function createGracefulShutdown({
  server,
  stopScheduler = stopRenewalAlertScheduler,
  disconnectDb = () => mongoose.disconnect(),
  timeoutMs = SHUTDOWN_TIMEOUT_MS,
  exit = (code) => process.exit(code),
} = {}) {
  let shutdownPromise = null;

  return function shutdown(signal = 'SIGTERM') {
    if (shutdownPromise) return shutdownPromise;

    shutdownPromise = (async () => {
      let exitCode = 0;
      console.log(JSON.stringify({ level: 'info', event: 'shutdown_started', signal }));

      const timer = setTimeout(() => {
        console.error(JSON.stringify({ level: 'error', event: 'shutdown_timeout', signal, timeoutMs }));
        exit(1);
      }, timeoutMs);
      timer.unref?.();

      try {
        await stopScheduler?.();
        if (server?.close) {
          await new Promise((resolve, reject) => {
            server.close((err) => (err ? reject(err) : resolve()));
            server.closeIdleConnections?.();
          });
        }
        await disconnectDb?.();
        console.log(JSON.stringify({ level: 'info', event: 'shutdown_complete', signal }));
      } catch (err) {
        exitCode = 1;
        console.error(JSON.stringify({ level: 'error', event: 'shutdown_failed', error: err?.message }));
      } finally {
        clearTimeout(timer);
      }

      exit(exitCode);
      return exitCode;
    })();

    return shutdownPromise;
  };
}

export async function startServer() {
  validateStartupConfig();
  const { connectDB } = await import('./config/db.js');
  await connectDB();

  const server = app.listen(PORT, () => {
    console.log(JSON.stringify({ level: 'info', event: 'server_started', port: PORT }));
  });

  startRenewalAlertScheduler();
  const shutdown = createGracefulShutdown({ server });
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  return { server, shutdown };
}

const isDirectExecution =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  startServer().catch((err) => {
    console.error(`[Startup Error] ${err.message}`);
    process.exit(1);
  });
}
