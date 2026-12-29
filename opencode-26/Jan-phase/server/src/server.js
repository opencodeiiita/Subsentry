import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';

import app, { logJson } from './app.js';
import { connectDB } from './config/db.js';
import { validateEncryptionConfig } from './config/gmail.config.js';
import {
  startRenewalAlertScheduler,
  stopRenewalAlertScheduler,
  waitForRenewalAlertIdle,
} from './jobs/renewalAlertJob.js';

const PORT = process.env.PORT || 5000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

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
  appInstance = app,
  stopScheduler = async () => {
    stopRenewalAlertScheduler();
    await waitForRenewalAlertIdle();
  },
  closeDb = () => mongoose.connection.close(false),
  timeoutMs = Number(process.env.SHUTDOWN_TIMEOUT_MS) || DEFAULT_SHUTDOWN_TIMEOUT_MS,
  logger = logJson,
  exit = (code) => process.exit(code),
} = {}) {
  const safeTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_SHUTDOWN_TIMEOUT_MS;
  let shutdownPromise = null;

  return function shutdown(signal = 'SIGTERM') {
    if (shutdownPromise) {
      logger('info', {
        event: 'shutdown_ignored_duplicate',
        signal,
      });
      return shutdownPromise;
    }

    shutdownPromise = (async () => {
      let exitCode = 0;
      let timedOut = false;

      if (appInstance?.locals) {
        appInstance.locals.isShuttingDown = true;
      }

      logger('info', {
        event: 'shutdown_started',
        signal,
        timeoutMs: safeTimeoutMs,
      });

      const forceTimer = setTimeout(() => {
        timedOut = true;
        logger('error', {
          event: 'shutdown_timeout',
          signal,
          timeoutMs: safeTimeoutMs,
        });
        exit(1);
      }, safeTimeoutMs);
      forceTimer.unref?.();

      try {
        try {
          if (typeof stopScheduler === 'function') {
            await stopScheduler();
          }
        } catch (err) {
          exitCode = 1;
          logger('error', {
            event: 'shutdown_scheduler_error',
            signal,
            errorName: err?.name || 'Error',
            errorMessage: err?.message || 'Unexpected error',
          });
        }

        if (server && typeof server.close === 'function') {
          try {
            await new Promise((resolve, reject) => {
              server.close((err) => {
                if (err) {
                  reject(err);
                } else {
                  resolve();
                }
              });
              server.closeIdleConnections?.();
            });
          } catch (err) {
            exitCode = 1;
            logger('error', {
              event: 'shutdown_server_close_error',
              signal,
              errorName: err?.name || 'Error',
              errorMessage: err?.message || 'Unexpected error',
            });
          }
        }

        if (typeof closeDb === 'function') {
          try {
            await closeDb();
          } catch (err) {
            exitCode = 1;
            logger('error', {
              event: 'shutdown_db_close_error',
              signal,
              errorName: err?.name || 'Error',
              errorMessage: err?.message || 'Unexpected error',
            });
          }
        }

        if (!timedOut) {
          logger('info', {
            event: 'shutdown_completed',
            signal,
            exitCode,
          });
          exit(exitCode);
        }
      } finally {
        clearTimeout(forceTimer);
      }
    })();

    return shutdownPromise;
  };
}

export function registerShutdownHandlers(shutdownFn, proc = process) {
  const onSigTerm = () => shutdownFn('SIGTERM');
  const onSigInt = () => shutdownFn('SIGINT');

  proc.on('SIGTERM', onSigTerm);
  proc.on('SIGINT', onSigInt);

  return () => {
    proc.off('SIGTERM', onSigTerm);
    proc.off('SIGINT', onSigInt);
  };
}

export async function startServer() {
  validateStartupConfig();
  await connectDB();

  let scheduler = null;
  const server = app.listen(PORT, () => {
    if (process.env.ENABLE_RENEWAL_ALERT_SCHEDULER !== 'false') {
      scheduler = startRenewalAlertScheduler();
    }
    logJson('info', {
      event: 'server_started',
      port: Number(PORT) || PORT,
    });
  });

  const shutdown = createGracefulShutdown({
    server,
    appInstance: app,
    stopScheduler: async () => {
      scheduler?.stop();
      await waitForRenewalAlertIdle();
    },
  });
  registerShutdownHandlers(shutdown);

  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer().catch((err) => {
    console.error(`[Startup Error] ${err.message}`);
    process.exit(1);
  });
}
