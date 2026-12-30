import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import app from './app.js';
import { validateEncryptionConfig } from './config/gmail.config.js';
import { startRenewalAlertScheduler, stopRenewalAlertScheduler } from './jobs/renewalAlertJob.js';

const PORT = process.env.PORT || 5000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10000;

export const validateStartupConfig = () => {
  const skipValidation =
    process.env.NODE_ENV === 'test' &&
    process.env.SKIP_STARTUP_KEY_VALIDATION === 'true';

  if (skipValidation) {
    return;
  }

  validateEncryptionConfig();
};

const closeHttpServer = (server) =>
  new Promise((resolve, reject) => {
    if (!server || typeof server.close !== 'function') {
      resolve();
      return;
    }

    try {
      server.close((error) => {
        if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
        else resolve();
      });
      server.closeIdleConnections?.();
    } catch (error) {
      if (error?.code === 'ERR_SERVER_NOT_RUNNING') resolve();
      else reject(error);
    }
  });

/**
 * Build an idempotent graceful-shutdown handler for the HTTP server, alert
 * scheduler and database. All collaborators are injectable for tests.
 */
export function createGracefulShutdown({
  server,
  stopScheduler = stopRenewalAlertScheduler,
  closeDatabase = async () => {
    const { default: mongoose } = await import('mongoose');
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  },
  timeoutMs = Number(process.env.SHUTDOWN_TIMEOUT_MS) || DEFAULT_SHUTDOWN_TIMEOUT_MS,
  logger = console,
  exit = (code) => {
    if (code === 0) {
      process.exitCode = 0;
    } else {
      // Force termination if graceful cleanup exceeded its timeout.
      process.exit(code);
    }
  },
} = {}) {
  let shutdownPromise = null;

  return function shutdown(signal = 'SIGTERM') {
    if (shutdownPromise) return shutdownPromise;

    logger.log?.(JSON.stringify({ level: 'info', msg: 'shutdown started', signal }));

    shutdownPromise = (async () => {
      let timer;
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Shutdown timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      });

      const cleanupPromise = (async () => {
        // Initiate close first so new connections are refused immediately.
        const serverClosed = closeHttpServer(server);
        await stopScheduler();
        await serverClosed;
        await closeDatabase();
      })();

      try {
        await Promise.race([cleanupPromise, timeoutPromise]);
        logger.log?.(JSON.stringify({ level: 'info', msg: 'shutdown complete', signal }));
        exit(0);
        return true;
      } catch (error) {
        // Best-effort forced cleanup after the bounded timeout or a cleanup error.
        try {
          server?.closeAllConnections?.();
        } catch {
          // Ignore errors while forcing connections closed.
        }
        void Promise.resolve()
          .then(() => closeDatabase())
          .catch(() => {});
        logger.error?.(
          JSON.stringify({
            level: 'error',
            msg: 'shutdown failed',
            signal,
            error: error?.message || String(error),
          })
        );
        exit(1);
        return false;
      } finally {
        clearTimeout(timer);
      }
    })();

    return shutdownPromise;
  };
}

export function registerShutdownSignals(shutdown, proc = process) {
  const handleTerm = () => {
    void shutdown('SIGTERM');
  };
  const handleInt = () => {
    void shutdown('SIGINT');
  };
  proc.on('SIGTERM', handleTerm);
  proc.on('SIGINT', handleInt);
  return () => {
    proc.removeListener('SIGTERM', handleTerm);
    proc.removeListener('SIGINT', handleInt);
  };
}

export async function startServer({
  port = PORT,
  installProcessHandlers = true,
  startScheduler = true,
} = {}) {
  validateStartupConfig();
  const { connectDB } = await import('./config/db.js');
  await connectDB();

  const server = await new Promise((resolve, reject) => {
    const listener = app.listen(port, () => {
      console.log(`SubSentry API running on port ${port}`);
      resolve(listener);
    });
    listener.once('error', reject);
  });

  if (startScheduler) startRenewalAlertScheduler();

  const shutdown = createGracefulShutdown({ server });
  if (installProcessHandlers) registerShutdownSignals(shutdown);

  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer().catch((err) => {
    console.error(`[Startup Error] ${err.message}`);
    process.exit(1);
  });
}
