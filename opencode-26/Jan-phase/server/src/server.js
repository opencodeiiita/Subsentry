import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateEncryptionConfig } from './config/gmail.config.js';
import { validateClerkAuthConfig } from './middleware/attachUser.js';

const PORT = process.env.PORT || 5000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

function defaultJsonLogger(level, payload = {}) {
  const line = JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    ...payload,
  });
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export const validateStartupConfig = () => {
  const skipValidation =
    process.env.NODE_ENV === 'test' &&
    process.env.SKIP_STARTUP_KEY_VALIDATION === 'true';

  if (skipValidation) {
    return;
  }

  validateEncryptionConfig();
  validateClerkAuthConfig();
};

function closeHttpServer(server) {
  if (!server || typeof server.close !== 'function') {
    return Promise.resolve();
  }

  if (server.listening === false) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    server.close((err) => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
    server.closeIdleConnections?.();
  });
}

/**
 * Create an idempotent graceful shutdown handler for SIGTERM/SIGINT.
 * Marks readiness 503 immediately, drains scheduler & HTTP traffic, closes MongoDB,
 * and enforces a bounded timeout fallback.
 */
export function createGracefulShutdown({
  server,
  appInstance,
  stopScheduler = async () => {
    const { stopRenewalAlertScheduler } = await import('./jobs/renewalAlertJob.js');
    return stopRenewalAlertScheduler({ waitForIdle: true });
  },
  closeDb = async () => {
    const { default: mongoose } = await import('mongoose');
    if (mongoose.connection?.readyState !== 0) {
      await mongoose.connection.close(false);
    }
  },
  timeoutMs = Number(process.env.SHUTDOWN_TIMEOUT_MS) || DEFAULT_SHUTDOWN_TIMEOUT_MS,
  logger = defaultJsonLogger,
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

    if (appInstance?.locals) {
      appInstance.locals.isShuttingDown = true;
    }

    logger('info', {
      event: 'shutdown_started',
      signal,
      timeoutMs: safeTimeoutMs,
    });

    let settled = false;
    let exitCode = 0;
    let forceTimer = null;

    const runStep = async (stepName, fn) => {
      if (typeof fn !== 'function') return;
      try {
        await fn();
      } catch (err) {
        exitCode = 1;
        logger('error', {
          event: `shutdown_${stepName}_error`,
          signal,
          errorName: err?.name || 'Error',
          errorMessage: String(err?.message || 'Unexpected error').slice(0, 240),
        });
      }
    };

    const cleanupPromise = (async () => {
      await runStep('scheduler', stopScheduler);
      await runStep('server_close', () => closeHttpServer(server));
      await runStep('db_close', closeDb);

      if (!settled) {
        settled = true;
        clearTimeout(forceTimer);
        logger('info', {
          event: 'shutdown_completed',
          signal,
          exitCode,
        });
        exit(exitCode);
      }
      return exitCode;
    })();

    const timeoutPromise = new Promise((resolve) => {
      forceTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          server?.closeAllConnections?.();
        } catch {
          // Ignore connection termination errors during timeout fallback.
        }
        logger('error', {
          event: 'shutdown_timeout',
          signal,
          timeoutMs: safeTimeoutMs,
        });
        exit(1);
        resolve(1);
      }, safeTimeoutMs);
      forceTimer.unref?.();
    });

    shutdownPromise = Promise.race([cleanupPromise, timeoutPromise]).finally(() => {
      clearTimeout(forceTimer);
    });
    // Suppress late errors if timeout settled first.
    cleanupPromise.catch(() => {});

    return shutdownPromise;
  };
}

/** Attach SIGTERM and SIGINT listeners once and return an idempotent unregister callback. */
export function registerShutdownHandlers(shutdownFn, proc = process) {
  let unregistered = false;
  const onSigTerm = () => void shutdownFn('SIGTERM');
  const onSigInt = () => void shutdownFn('SIGINT');

  proc.on('SIGTERM', onSigTerm);
  proc.on('SIGINT', onSigInt);

  return () => {
    if (unregistered) return;
    unregistered = true;
    proc.off('SIGTERM', onSigTerm);
    proc.off('SIGINT', onSigInt);
  };
}

export async function startServer() {
  validateStartupConfig();
  const [
    { default: app, logJson },
    { connectDB },
    { startRenewalAlertScheduler, stopRenewalAlertScheduler },
  ] = await Promise.all([
    import('./app.js'),
    import('./config/db.js'),
    import('./jobs/renewalAlertJob.js'),
  ]);

  await connectDB();
  app.locals.isShuttingDown = false;

  const server = app.listen(PORT, () => {
    if (process.env.ENABLE_RENEWAL_ALERT_SCHEDULER !== 'false') {
      startRenewalAlertScheduler();
    }
    logJson('info', {
      event: 'server_started',
      port: Number(PORT) || PORT,
    });
  });

  const shutdown = createGracefulShutdown({
    server,
    appInstance: app,
    stopScheduler: () => stopRenewalAlertScheduler({ waitForIdle: true }),
    logger: logJson,
  });
  const unregisterSignals = registerShutdownHandlers(shutdown);
  server.once('close', unregisterSignals);

  return server;
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(path.resolve(process.argv[1])) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  startServer().catch((err) => {
    console.error(`[Startup Error] ${err.message}`);
    process.exit(1);
  });
}
