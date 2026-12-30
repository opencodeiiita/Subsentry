import EventEmitter from 'node:events';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import app, { createApp } from '../src/app.js';
import {
  startRenewalAlertScheduler,
  stopRenewalAlertScheduler,
  waitForRenewalAlertIdle,
} from '../src/jobs/renewalAlertJob.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const originalReadyStateDescriptor = Object.getOwnPropertyDescriptor(
  mongoose.connection,
  'readyState',
);

function mockMongooseReadyState(state) {
  Object.defineProperty(mongoose.connection, 'readyState', {
    configurable: true,
    get: () => state,
  });
}

function restoreMongooseReadyState() {
  if (originalReadyStateDescriptor) {
    Object.defineProperty(
      mongoose.connection,
      'readyState',
      originalReadyStateDescriptor,
    );
  } else {
    delete mongoose.connection.readyState;
  }
}

async function importServerModule() {
  const hadMongoUri = Object.prototype.hasOwnProperty.call(
    process.env,
    'MONGO_URI',
  );
  const prevMongoUri = process.env.MONGO_URI;
  if (!process.env.MONGO_URI) {
    process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/subsentry_test';
  }
  try {
    return await import('../src/server.js');
  } finally {
    if (!hadMongoUri) {
      delete process.env.MONGO_URI;
    } else {
      process.env.MONGO_URI = prevMongoUri;
    }
  }
}

afterEach(() => {
  restoreMongooseReadyState();
  stopRenewalAlertScheduler();
  app.locals.isShuttingDown = false;
  vi.restoreAllMocks();
});

describe('SubSentry API baseline smoke tests', () => {
  it('GET / returns 200 and health text without MongoDB', async () => {
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
    expect(res.text).toBe('SubSentry API running');
  });

  it('GET / accepts x-user-id and Bearer JWT headers', async () => {
    const res = await request(app)
      .get('/')
      .set('x-user-id', 'test-user')
      .set('Authorization', 'Bearer test-token');
    expect(res.status).toBe(200);
  });

  it('protected routes return 401 when unauthenticated', async () => {
    const res = await request(app).get('/api/subscriptions');
    expect(res.status).toBe(401);
  });

  it('returns 404 for unknown routes', async () => {
    const res = await request(app).get('/api/nonexistent-route');
    expect(res.status).toBe(404);
  });
});

describe('Liveness (/health) and DB readiness (/ready) probes', () => {
  it('GET /health returns 200 with Cache-Control: no-store even when MongoDB is disconnected', async () => {
    mockMongooseReadyState(0);

    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.status).toBe('ok');
    expect(typeof res.body.uptime).toBe('number');
    expect(res.body.uptime).toBeGreaterThanOrEqual(0);
    expect(typeof res.body.timestamp).toBe('string');
  });

  it('GET /ready returns 200 with Cache-Control: no-store when MongoDB is connected', async () => {
    mockMongooseReadyState(1);

    const res = await request(app).get('/ready');

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual(
      expect.objectContaining({
        status: 'ready',
        db: 'connected',
      }),
    );
    expect(typeof res.body.timestamp).toBe('string');
  });

  it('GET /ready returns 503 immediately without hanging when MongoDB is disconnected', async () => {
    mockMongooseReadyState(0);

    const start = Date.now();
    const res = await request(app).get('/ready');
    const elapsedMs = Date.now() - start;

    expect(res.status).toBe(503);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual(
      expect.objectContaining({
        status: 'not_ready',
        db: 'disconnected',
      }),
    );
    expect(elapsedMs).toBeLessThan(500);
  });

  it('GET /ready returns 503 immediately when MongoDB is connecting/reconnecting', async () => {
    mockMongooseReadyState(2);

    const res = await request(app).get('/ready');

    expect(res.status).toBe(503);
    expect(res.body).toEqual(
      expect.objectContaining({
        status: 'not_ready',
        db: 'connecting',
      }),
    );
  });

  it('GET /ready returns 503 shutting_down during graceful shutdown even if DB is connected', async () => {
    mockMongooseReadyState(1);
    const testApp = createApp();
    testApp.locals.isShuttingDown = true;

    const res = await request(testApp).get('/ready');

    expect(res.status).toBe(503);
    expect(res.body).toEqual(
      expect.objectContaining({
        status: 'shutting_down',
        db: 'connected',
      }),
    );
  });
});

describe('Correlation ID (X-Request-Id) and structured JSON logging', () => {
  it('generates a UUID X-Request-Id header when not provided by caller', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).toMatch(UUID_REGEX);

    const requestLog = logSpy.mock.calls
      .map(([line]) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .find((entry) => entry?.event === 'http_request');

    expect(requestLog).toBeDefined();
    expect(requestLog.requestId).toBe(res.headers['x-request-id']);
    expect(requestLog.method).toBe('GET');
    expect(requestLog.path).toBe('/health');
    expect(requestLog.statusCode).toBe(200);
    expect(typeof requestLog.durationMs).toBe('number');
    expect(typeof requestLog.timestamp).toBe('string');
  });

  it('propagates caller-provided X-Request-Id header and never logs sensitive headers or query secrets', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const callerId = 'req-trace-abc-12345';

    const res = await request(app)
      .get('/health?token=super-secret-query-token&email=user@example.com')
      .set('X-Request-Id', callerId)
      .set('Authorization', 'Bearer super-secret-jwt-token')
      .set('Cookie', 'session=super-secret-cookie')
      .set('x-user-id', 'sensitive-user-id');

    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).toBe(callerId);

    const serializedLogs = logSpy.mock.calls.map(([line]) => String(line)).join('\n');
    expect(serializedLogs).toContain(callerId);
    expect(serializedLogs).not.toContain('super-secret-jwt-token');
    expect(serializedLogs).not.toContain('super-secret-cookie');
    expect(serializedLogs).not.toContain('super-secret-query-token');
    expect(serializedLogs).not.toContain('user@example.com');
    expect(serializedLogs).not.toContain('sensitive-user-id');
  });

  it('preserves full mounted route path in structured logs without query params', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await request(app)
      .get('/api/subscriptions?secret=do-not-log')
      .set('X-Request-Id', 'sub-path-check-1');

    expect(res.status).toBe(401);

    const requestLog = warnSpy.mock.calls
      .map(([line]) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .find((entry) => entry?.event === 'http_request');

    expect(requestLog).toBeDefined();
    expect(requestLog.requestId).toBe('sub-path-check-1');
    expect(requestLog.path).toBe('/api/subscriptions');
    expect(requestLog.statusCode).toBe(401);
  });

  it('replaces invalid X-Request-Id values with a fresh UUID', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const res = await request(app)
      .get('/health')
      .set('X-Request-Id', 'invalid id with spaces');

    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).toMatch(UUID_REGEX);
    expect(res.headers['x-request-id']).not.toBe('invalid id with spaces');
  });

  it('logs structured JSON errors with requestId for 5xx responses without leaking headers', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const testApp = createApp();
    // Insert a throwing route right before the final notFoundHandler/errorHandler layers.
    testApp.get('/boom-test', () => {
      throw new Error('simulated internal failure');
    });
    const layers = testApp._router.stack;
    const boomLayer = layers.pop();
    const errorHandlerIdx = layers.length - 3;
    layers.splice(errorHandlerIdx, 0, boomLayer);

    const res = await request(testApp)
      .get('/boom-test')
      .set('X-Request-Id', 'err-trace-999')
      .set('Authorization', 'Bearer secret-do-not-log');

    expect(res.status).toBe(500);
    expect(res.headers['x-request-id']).toBe('err-trace-999');

    const parsedErrors = errorSpy.mock.calls
      .map(([line]) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);

    const httpErrorLog = parsedErrors.find((entry) => entry.event === 'http_error');
    expect(httpErrorLog).toBeDefined();
    expect(httpErrorLog.requestId).toBe('err-trace-999');
    expect(httpErrorLog.statusCode).toBe(500);
    expect(httpErrorLog.path).toBe('/boom-test');

    const allErrorText = errorSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(allErrorText).not.toContain('secret-do-not-log');
  });
});

describe('Graceful shutdown and renewalAlertJob scheduler cleanup', () => {
  it('starts and idempotently stops the renewalAlertJob scheduler', () => {
    const runJob = vi.fn().mockResolvedValue({ sent: 0, failed: 0, skipped: 0 });

    const scheduler = startRenewalAlertScheduler({ intervalMs: 60_000, runJob });
    expect(scheduler.isActive()).toBe(true);

    expect(scheduler.stop()).toBe(true);
    expect(scheduler.isActive()).toBe(false);
    expect(stopRenewalAlertScheduler()).toBe(false);
  });

  it('waits for an in-flight renewalAlertJob tick to finish before closing DB during shutdown', async () => {
    const { createGracefulShutdown } = await importServerModule();
    const order = [];
    let releaseTick;
    let tickStarted;
    const tickStartedPromise = new Promise((resolve) => {
      tickStarted = resolve;
    });

    const scheduler = startRenewalAlertScheduler({
      intervalMs: 15,
      runJob: () =>
        new Promise((resolve) => {
          order.push('job.start');
          tickStarted();
          releaseTick = () => {
            order.push('job.end');
            resolve({ sent: 1, failed: 0, skipped: 0 });
          };
        }),
    });

    await tickStartedPromise;

    const fakeServer = {
      close: vi.fn((cb) => {
        order.push('server.close');
        cb();
      }),
      closeIdleConnections: vi.fn(),
    };
    const closeDb = vi.fn(async () => {
      order.push('db.close');
    });
    const exit = vi.fn();

    const shutdown = createGracefulShutdown({
      server: fakeServer,
      appInstance: createApp(),
      stopScheduler: async () => {
        scheduler.stop();
        await waitForRenewalAlertIdle();
      },
      closeDb,
      timeoutMs: 2000,
      logger: vi.fn(),
      exit,
    });

    const shutdownPromise = shutdown('SIGTERM');
    setTimeout(() => releaseTick(), 20);
    await shutdownPromise;

    expect(scheduler.isActive()).toBe(false);
    expect(fakeServer.closeIdleConnections).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['job.start', 'job.end', 'server.close', 'db.close']);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('runs shutdown cleanup in order and exits with code 0', async () => {
    const { createGracefulShutdown } = await importServerModule();
    const order = [];
    const testApp = createApp();
    const fakeServer = {
      close: vi.fn((cb) => {
        order.push('server.close');
        cb();
      }),
      closeIdleConnections: vi.fn(),
    };
    const stopScheduler = vi.fn(() => {
      order.push('scheduler.stop');
    });
    const closeDb = vi.fn(async () => {
      order.push('db.close');
    });
    const logger = vi.fn();
    const exit = vi.fn((code) => {
      order.push(`exit:${code}`);
    });

    const shutdown = createGracefulShutdown({
      server: fakeServer,
      appInstance: testApp,
      stopScheduler,
      closeDb,
      timeoutMs: 2000,
      logger,
      exit,
    });

    await shutdown('SIGTERM');

    expect(testApp.locals.isShuttingDown).toBe(true);
    expect(fakeServer.closeIdleConnections).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['scheduler.stop', 'server.close', 'db.close', 'exit:0']);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('is idempotent across repeated SIGTERM and SIGINT signals', async () => {
    const { createGracefulShutdown, registerShutdownHandlers } = await importServerModule();
    const fakeProc = new EventEmitter();
    let resolveServerClose;
    let notifyServerCloseCalled;
    const serverCloseCalled = new Promise((resolve) => {
      notifyServerCloseCalled = resolve;
    });
    const fakeServer = {
      close: vi.fn((cb) => {
        resolveServerClose = cb;
        notifyServerCloseCalled();
      }),
    };
    const stopScheduler = vi.fn();
    const closeDb = vi.fn().mockResolvedValue(undefined);
    const logger = vi.fn();
    const exit = vi.fn();

    const shutdown = createGracefulShutdown({
      server: fakeServer,
      appInstance: createApp(),
      stopScheduler,
      closeDb,
      timeoutMs: 2000,
      logger,
      exit,
    });

    const unregister = registerShutdownHandlers(shutdown, fakeProc);

    const p1 = shutdown('SIGTERM');
    const p2 = shutdown('SIGINT');
    fakeProc.emit('SIGTERM');
    fakeProc.emit('SIGINT');

    expect(p2).toBe(p1);
    await serverCloseCalled;
    resolveServerClose();
    await p1;

    unregister();

    expect(stopScheduler).toHaveBeenCalledTimes(1);
    expect(fakeServer.close).toHaveBeenCalledTimes(1);
    expect(closeDb).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('enforces bounded timeout fallback when shutdown hangs', async () => {
    const { createGracefulShutdown } = await importServerModule();
    const hangingServer = {
      close: vi.fn(() => {
        // Intentionally never invokes callback to simulate stuck connection.
      }),
    };
    const logger = vi.fn();
    const exit = vi.fn();

    const shutdown = createGracefulShutdown({
      server: hangingServer,
      appInstance: createApp(),
      stopScheduler: vi.fn(),
      closeDb: vi.fn(),
      timeoutMs: 40,
      logger,
      exit,
    });

    shutdown('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 90));

    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(logger).toHaveBeenCalledWith(
      'error',
      expect.objectContaining({
        event: 'shutdown_timeout',
        signal: 'SIGTERM',
      }),
    );
  });

  it('closes a real HTTP server, flips /ready to 503, and stops scheduler cleanly', async () => {
    const { createGracefulShutdown } = await importServerModule();
    mockMongooseReadyState(1);

    const testApp = createApp();
    const server = await new Promise((resolve) => {
      const s = testApp.listen(0, () => resolve(s));
    });
    const scheduler = startRenewalAlertScheduler({
      intervalMs: 60_000,
      runJob: vi.fn(),
    });
    const closeDb = vi.fn().mockResolvedValue(undefined);
    const exit = vi.fn();

    const shutdown = createGracefulShutdown({
      server,
      appInstance: testApp,
      stopScheduler: () => scheduler.stop(),
      closeDb,
      timeoutMs: 2000,
      logger: vi.fn(),
      exit,
    });

    await shutdown('SIGINT');

    expect(scheduler.isActive()).toBe(false);
    expect(server.listening).toBe(false);
    expect(closeDb).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);

    const readyRes = await request(testApp).get('/ready');
    expect(readyRes.status).toBe(503);
    expect(readyRes.body.status).toBe('shutting_down');
  });

  it('GET /ready returns 503 immediately when MongoDB is disconnecting (readyState 3)', async () => {
    mockMongooseReadyState(3);
    const testApp = createApp();
    const res = await request(testApp).get('/ready');

    expect(res.status).toBe(503);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.status).toBe('not_ready');
    expect(res.body.db).toBe('disconnecting');
  });

  it('GET /health stays 200 during graceful shutdown while /ready returns 503', async () => {
    mockMongooseReadyState(1);
    const testApp = createApp();
    testApp.locals.isShuttingDown = true;

    const healthRes = await request(testApp).get('/health');
    const readyRes = await request(testApp).get('/ready');

    expect(healthRes.status).toBe(200);
    expect(healthRes.headers['cache-control']).toBe('no-store');
    expect(healthRes.body.status).toBe('ok');
    expect(readyRes.status).toBe(503);
    expect(readyRes.body.status).toBe('shutting_down');
  });

  it('exposes X-Request-Id in CORS Access-Control-Expose-Headers for allowed origins', async () => {
    const origin = 'http://localhost:3000';
    const prevClientUrl = process.env.CLIENT_URL;
    process.env.CLIENT_URL = origin;
    try {
      const testApp = createApp();
      const res = await request(testApp).get('/health').set('Origin', origin);

      expect(res.status).toBe(200);
      expect(res.headers['access-control-expose-headers']).toContain('X-Request-Id');
    } finally {
      if (prevClientUrl === undefined) {
        delete process.env.CLIENT_URL;
      } else {
        process.env.CLIENT_URL = prevClientUrl;
      }
    }
  });

  it('continues closing server and DB and exits 1 when stopScheduler throws', async () => {
    const { createGracefulShutdown } = await import('../src/server.js');
    const testApp = createApp();
    const server = {
      close: vi.fn((cb) => cb()),
      closeIdleConnections: vi.fn(),
    };
    const closeDb = vi.fn().mockResolvedValue(undefined);
    const logger = vi.fn();
    const exit = vi.fn();

    const shutdown = createGracefulShutdown({
      server,
      appInstance: testApp,
      stopScheduler: vi.fn().mockRejectedValue(new Error('scheduler boom')),
      closeDb,
      timeoutMs: 2000,
      logger,
      exit,
    });

    await shutdown('SIGTERM');

    expect(server.close).toHaveBeenCalledTimes(1);
    expect(closeDb).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(logger).toHaveBeenCalledWith(
      'error',
      expect.objectContaining({ event: 'shutdown_scheduler_error' }),
    );
  });

  it('continues closing DB and exits 1 when server.close reports an error', async () => {
    const { createGracefulShutdown } = await import('../src/server.js');
    const testApp = createApp();
    const server = {
      close: vi.fn((cb) => cb(new Error('server close boom'))),
      closeIdleConnections: vi.fn(),
    };
    const closeDb = vi.fn().mockResolvedValue(undefined);
    const logger = vi.fn();
    const exit = vi.fn();

    const shutdown = createGracefulShutdown({
      server,
      appInstance: testApp,
      stopScheduler: vi.fn().mockResolvedValue(undefined),
      closeDb,
      timeoutMs: 2000,
      logger,
      exit,
    });

    await shutdown('SIGTERM');

    expect(server.close).toHaveBeenCalledTimes(1);
    expect(closeDb).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(logger).toHaveBeenCalledWith(
      'error',
      expect.objectContaining({ event: 'shutdown_server_close_error' }),
    );
  });
});
