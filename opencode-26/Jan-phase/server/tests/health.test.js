import EventEmitter from 'node:events';
import http from 'node:http';
import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import app, {
  captureRequestError,
  createApp,
  getRequestId,
  logJson,
  requestContextLogger,
} from '../src/app.js';
import { notFoundHandler } from '../src/middleware/errorHandler.js';
import {
  getRenewalAlertSchedulerState,
  runRenewalAlertJob,
  startRenewalAlertScheduler,
  stopRenewalAlertScheduler,
} from '../src/jobs/renewalAlertJob.js';
import {
  createGracefulShutdown,
  registerShutdownHandlers,
} from '../src/server.js';
import { AlertRule } from '../src/models/AlertRule.js';
import { NotificationLog } from '../src/models/NotificationLog.js';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function mockMongoReadyState(state) {
  return vi.spyOn(mongoose.connection, 'readyState', 'get').mockReturnValue(state);
}

function parseJsonLogCalls(spy) {
  return spy.mock.calls
    .map((args) => {
      try {
        return JSON.parse(String(args[0]));
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

afterEach(async () => {
  await stopRenewalAlertScheduler({ waitForIdle: true });
  app.locals.isShuttingDown = false;
  vi.useRealTimers();
  vi.unstubAllEnvs();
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

describe('Liveness (/health) and readiness (/ready) probes', () => {
  it('GET /health responds 200 with no-store even when MongoDB is disconnected', async () => {
    const readySpy = mockMongoReadyState(0);

    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual(
      expect.objectContaining({
        status: 'ok',
        service: 'subsentry-api',
      }),
    );
    expect(typeof res.body.uptimeSeconds).toBe('number');
    expect(typeof res.body.timestamp).toBe('string');
    expect(readySpy).not.toHaveBeenCalled();
  });

  it('GET /ready returns 200 when connected and 503 immediately for unavailable states', async () => {
    const readySpy = mockMongoReadyState(1);
    const connectedRes = await request(app).get('/ready');
    expect(connectedRes.status).toBe(200);
    expect(connectedRes.headers['cache-control']).toBe('no-store');
    expect(connectedRes.body).toEqual(
      expect.objectContaining({
        status: 'ready',
        db: { readyState: 1, state: 'connected' },
      }),
    );

    const unavailableStates = [
      [0, 'disconnected'],
      [2, 'connecting'],
      [3, 'disconnecting'],
      [99, 'unknown'],
    ];

    for (const [state, label] of unavailableStates) {
      readySpy.mockReturnValue(state);
      const start = Date.now();
      const res = await request(app).get('/ready');
      expect(res.status).toBe(503);
      expect(Date.now() - start).toBeLessThan(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).toEqual(
        expect.objectContaining({
          status: 'not_ready',
          db: { readyState: state, state: label },
        }),
      );
      expect(JSON.stringify(res.body)).not.toMatch(/mongodb(\+srv)?:\/\//i);
    }
  });

  it('GET /ready flips to 503 shutting_down immediately during shutdown even while DB is connected', async () => {
    mockMongoReadyState(1);
    app.locals.isShuttingDown = true;

    const res = await request(app).get('/ready');

    expect(res.status).toBe(503);
    expect(res.body).toEqual(
      expect.objectContaining({
        status: 'shutting_down',
        db: { readyState: 1, state: 'connected' },
      }),
    );
  });

  it('keeps /health and /ready outside API rate limiters', async () => {
    vi.stubEnv('RATE_LIMIT_IN_TESTS', 'true');
    vi.stubEnv('RATE_LIMIT_API_MAX', '1');
    mockMongoReadyState(1);
    const probeApp = createApp();

    for (let i = 0; i < 4; i += 1) {
      const h = await request(probeApp).get('/health');
      const r = await request(probeApp).get('/ready');
      expect(h.status).toBe(200);
      expect(r.status).toBe(200);
    }
  });
});

describe('Request correlation IDs and AsyncLocalStorage isolation', () => {
  it('generates a UUID when X-Request-Id is missing and replaces invalid/malformed/overlong values', async () => {
    const missing = await request(app).get('/health');
    expect(missing.headers['x-request-id']).toMatch(UUID_PATTERN);

    const invalidInputs = [
      '',
      '   ',
      'bad id with spaces',
      'a'.repeat(129),
      '<script>alert(1)</script>',
      'id/with/slashes',
    ];

    for (const badId of invalidInputs) {
      const res = await request(app).get('/health').set('X-Request-Id', badId);
      expect(res.headers['x-request-id']).toMatch(UUID_PATTERN);
      expect(res.headers['x-request-id']).not.toBe(badId);
    }
  });

  it('preserves valid X-Request-Id across headers, CORS exposure, and error responses', async () => {
    vi.stubEnv('CLIENT_URL', 'http://localhost:3000');

    const okRes = await request(app)
      .get('/health')
      .set('Origin', 'http://localhost:3000')
      .set('X-Request-Id', 'edge-gw_trace:987');

    expect(okRes.status).toBe(200);
    expect(okRes.headers['x-request-id']).toBe('edge-gw_trace:987');
    expect(okRes.headers['access-control-expose-headers']).toContain('X-Request-Id');

    const notFoundRes = await request(app)
      .get('/missing-endpoint')
      .set('X-Request-Id', 'err-trace-404');

    expect(notFoundRes.status).toBe(404);
    expect(notFoundRes.headers['x-request-id']).toBe('err-trace-404');

    const corsDeniedRes = await request(app)
      .get('/health')
      .set('Origin', 'https://evil.example')
      .set('X-Request-Id', 'err-trace-cors');

    expect(corsDeniedRes.status).toBe(403);
    expect(corsDeniedRes.headers['x-request-id']).toBe('err-trace-cors');
  });

  it('isolates request IDs across concurrent overlapping async requests', async () => {
    const testApp = express();
    testApp.use(requestContextLogger);
    testApp.get('/async-probe', async (req, res) => {
      const before = getRequestId();
      await new Promise((resolve) =>
        setTimeout(resolve, req.query.delay === 'slow' ? 25 : 2),
      );
      const after = getRequestId();
      res.json({ before, after, headerId: req.requestId });
    });

    const [slowRes, fastRes] = await Promise.all([
      request(testApp)
        .get('/async-probe?delay=slow')
        .set('X-Request-Id', 'req-slow-1'),
      request(testApp)
        .get('/async-probe?delay=fast')
        .set('X-Request-Id', 'req-fast-2'),
    ]);

    expect(slowRes.body).toEqual({
      before: 'req-slow-1',
      after: 'req-slow-1',
      headerId: 'req-slow-1',
    });
    expect(fastRes.body).toEqual({
      before: 'req-fast-2',
      after: 'req-fast-2',
      headerId: 'req-fast-2',
    });
  });
});

describe('Structured JSON request logging and security redaction', () => {
  it('logs valid single-line JSON without Authorization, Cookies, tokens, or query PII', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const res = await request(app)
      .get('/health?token=top-secret&email=victim@example.com&password=hunter2')
      .set('X-Request-Id', 'sec-log-check-1')
      .set('Authorization', 'Bearer super-secret-jwt-token')
      .set('Cookie', 'session=secret-cookie-value');

    expect(res.status).toBe(200);

    const parsed = parseJsonLogCalls(logSpy).filter(
      (e) => e.requestId === 'sec-log-check-1',
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toEqual(
      expect.objectContaining({
        level: 'info',
        event: 'http_request',
        requestId: 'sec-log-check-1',
        method: 'GET',
        path: '/health',
        statusCode: 200,
      }),
    );
    expect(typeof parsed[0].timestamp).toBe('string');
    expect(parsed[0].durationMs).toBeGreaterThanOrEqual(0);

    const rawLine = JSON.stringify(parsed[0]);
    expect(rawLine).not.toContain('super-secret-jwt-token');
    expect(rawLine).not.toContain('secret-cookie-value');
    expect(rawLine).not.toContain('top-secret');
    expect(rawLine).not.toContain('victim@example.com');
    expect(rawLine).not.toContain('hunter2');
  });

  it('logs warn on 4xx and emits one sanitized error entry on 5xx without leaking URIs, tokens, or newlines', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const warnRes = await request(app)
      .get('/nonexistent-endpoint?code=oauth-secret')
      .set('X-Request-Id', 'warn-log-1');
    expect(warnRes.status).toBe(404);

    const warnEntries = parseJsonLogCalls(warnSpy).filter(
      (e) => e.requestId === 'warn-log-1',
    );
    expect(warnEntries).toHaveLength(1);
    expect(warnEntries[0]).toMatchObject({
      level: 'warn',
      event: 'http_request',
      path: '/nonexistent-endpoint',
      statusCode: 404,
    });
    expect(JSON.stringify(warnEntries[0])).not.toContain('oauth-secret');

    const errApp = express();
    errApp.use(requestContextLogger);
    errApp.get('/boom', (_req, _res, next) => {
      next(
        new Error(
          'DB error mongodb+srv://admin:s3cr3tPass@cluster0.example.net/db Bearer raw.jwt.tok\r\nFAKE_LOG',
        ),
      );
    });
    errApp.use(notFoundHandler);
    errApp.use(captureRequestError);

    const errRes = await request(errApp)
      .get('/boom?token=query-secret')
      .set('X-Request-Id', 'err-log-500');

    expect(errRes.status).toBe(500);
    expect(errRes.headers['x-request-id']).toBe('err-log-500');

    const errEntries = parseJsonLogCalls(errSpy).filter(
      (e) => e.requestId === 'err-log-500',
    );
    expect(errEntries).toHaveLength(1);
    expect(errEntries[0]).toMatchObject({
      level: 'error',
      event: 'http_request',
      requestId: 'err-log-500',
      method: 'GET',
      path: '/boom',
      statusCode: 500,
      error: {
        name: 'Error',
      },
    });
    const serializedErr = JSON.stringify(errEntries[0]);
    expect(serializedErr).not.toContain('s3cr3tPass');
    expect(serializedErr).not.toContain('raw.jwt.tok');
    expect(serializedErr).not.toContain('query-secret');
    expect(errEntries[0].error.message).not.toMatch(/[\r\n]/);
  });

  it('never crashes when logJson receives a circular payload', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const circular = {};
    circular.self = circular;

    expect(() => logJson('info', circular)).not.toThrow();
    const entries = parseJsonLogCalls(errSpy);
    expect(entries.some((e) => e.event === 'logger_serialization_error')).toBe(
      true,
    );
  });
});

describe('Renewal alert scheduler lifecycle', () => {
  it('starts idempotently without duplicate timers, prevents overlapping runs, and handles failures safely', async () => {
    vi.useFakeTimers();

    let runs = 0;
    let releaseRun;
    const errors = [];
    const runJob = vi.fn(() => {
      runs += 1;
      if (runs === 1) {
        return new Promise((resolve) => {
          releaseRun = resolve;
        });
      }
      return Promise.reject(new Error('transient smtp error'));
    });

    const handleA = startRenewalAlertScheduler({
      intervalMs: 1000,
      runJob,
      onError: (err) => errors.push(err.message),
    });
    const handleB = startRenewalAlertScheduler({ intervalMs: 1000, runJob });

    expect(handleA.getState()).toMatchObject({ running: true, inFlight: false });
    expect(handleB.getState()).toMatchObject({ running: true, inFlight: false });
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(3500);
    // Overlap guard ensures the slow first run blocks subsequent interval ticks.
    expect(runJob).toHaveBeenCalledTimes(1);
    expect(getRenewalAlertSchedulerState().inFlight).toBe(true);

    releaseRun({ sent: 1, failed: 0, skipped: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(getRenewalAlertSchedulerState().inFlight).toBe(false);

    // Next tick executes and rejects safely without crashing or unhandled rejection.
    await vi.advanceTimersByTimeAsync(1000);
    expect(runJob).toHaveBeenCalledTimes(2);
    expect(errors).toEqual(['transient smtp error']);

    await stopRenewalAlertScheduler();
    await stopRenewalAlertScheduler();
    expect(getRenewalAlertSchedulerState()).toMatchObject({
      running: false,
      inFlight: false,
      stopped: true,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('drains an active in-flight execution when stopping and prevents later ticks', async () => {
    vi.useFakeTimers();

    let completed = false;
    let finishJob;
    const runJob = vi.fn(
      () =>
        new Promise((resolve) => {
          finishJob = () => {
            completed = true;
            resolve({ sent: 2, failed: 0, skipped: 0 });
          };
        }),
    );

    startRenewalAlertScheduler({ intervalMs: 500, runJob });
    await vi.advanceTimersByTimeAsync(500);
    expect(runJob).toHaveBeenCalledTimes(1);

    const stopPromise = stopRenewalAlertScheduler({ waitForIdle: true });
    expect(getRenewalAlertSchedulerState().running).toBe(false);
    expect(completed).toBe(false);

    finishJob();
    await stopPromise;
    expect(completed).toBe(true);

    await vi.advanceTimersByTimeAsync(5000);
    expect(runJob).toHaveBeenCalledTimes(1);
  });

  it('preserves manual runRenewalAlertJob invocation', async () => {
    vi.spyOn(NotificationLog, 'init').mockResolvedValue(undefined);
    vi.spyOn(NotificationLog, 'updateMany').mockResolvedValue({ modifiedCount: 0 });
    vi.spyOn(AlertRule, 'find').mockReturnValue({
      lean: () => ({
        cursor: async function* emptyCursor() {},
      }),
    });

    const totals = await runRenewalAlertJob({ now: new Date('2026-06-01T00:00:00Z') });
    expect(totals).toEqual({ sent: 0, failed: 0, skipped: 0 });
  });
});

describe('Graceful shutdown and signal handling', () => {
  it('importing server.js does not auto-bind a listening socket or require MONGO_URI', () => {
    expect(typeof createGracefulShutdown).toBe('function');
    expect(typeof registerShutdownHandlers).toBe('function');
  });

  it('handles repeated and mixed SIGTERM/SIGINT idempotently and cleans up in order', async () => {
    const events = [];
    const testApp = createApp();
    const stopScheduler = vi.fn(async () => events.push('scheduler_stopped'));
    const close = vi.fn((cb) => {
      events.push('http_closed');
      cb();
    });
    const closeIdleConnections = vi.fn(() => events.push('idle_closed'));
    const closeDb = vi.fn(async () => events.push('db_closed'));
    const exit = vi.fn();
    const logger = vi.fn();

    const shutdown = createGracefulShutdown({
      server: { close, closeIdleConnections, listening: true },
      appInstance: testApp,
      stopScheduler,
      closeDb,
      timeoutMs: 2000,
      logger,
      exit,
    });

    const proc = new EventEmitter();
    const unregister = registerShutdownHandlers(shutdown, proc);

    proc.emit('SIGTERM');
    proc.emit('SIGTERM');
    proc.emit('SIGINT');

    await vi.waitFor(() => {
      expect(exit).toHaveBeenCalledTimes(1);
    });

    expect(testApp.locals.isShuttingDown).toBe(true);
    expect(stopScheduler).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(closeIdleConnections).toHaveBeenCalledTimes(1);
    expect(closeDb).toHaveBeenCalledTimes(1);
    expect(events).toContain('idle_closed');
    expect(events.indexOf('scheduler_stopped')).toBeLessThan(
      events.indexOf('http_closed'),
    );
    expect(events.indexOf('http_closed')).toBeLessThan(
      events.indexOf('db_closed'),
    );
    expect(exit).toHaveBeenCalledWith(0);

    unregister();
    expect(proc.listenerCount('SIGTERM')).toBe(0);
    expect(proc.listenerCount('SIGINT')).toBe(0);
  });

  it('continues closing remaining resources when one step throws and exits with code 1', async () => {
    const stopScheduler = vi.fn().mockRejectedValue(new Error('scheduler boom'));
    const close = vi.fn((cb) => cb(new Error('http close boom')));
    const closeDb = vi.fn().mockRejectedValue(new Error('db boom'));
    const exit = vi.fn();
    const logger = vi.fn();

    const shutdown = createGracefulShutdown({
      server: { close, listening: true },
      stopScheduler,
      closeDb,
      timeoutMs: 2000,
      logger,
      exit,
    });

    const code = await shutdown('SIGTERM');

    expect(code).toBe(1);
    expect(stopScheduler).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(closeDb).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('enforces bounded timeout fallback, terminates hanging connections, and clears timer on normal exit', async () => {
    const closeAllConnections = vi.fn();
    const exitTimeout = vi.fn();
    const logger = vi.fn();

    const hangingShutdown = createGracefulShutdown({
      server: { close: () => {}, closeAllConnections, listening: true },
      stopScheduler: vi.fn(),
      closeDb: vi.fn(),
      timeoutMs: 30,
      logger,
      exit: exitTimeout,
    });

    const timeoutCode = await hangingShutdown('SIGTERM');

    expect(timeoutCode).toBe(1);
    expect(closeAllConnections).toHaveBeenCalledTimes(1);
    expect(exitTimeout).toHaveBeenCalledTimes(1);
    expect(exitTimeout).toHaveBeenCalledWith(1);
    expect(logger).toHaveBeenCalledWith(
      'error',
      expect.objectContaining({ event: 'shutdown_timeout', signal: 'SIGTERM' }),
    );

    vi.useFakeTimers();
    const exitNormal = vi.fn();
    const fastShutdown = createGracefulShutdown({
      server: { close: (cb) => cb(), listening: true },
      stopScheduler: vi.fn().mockResolvedValue(undefined),
      closeDb: vi.fn().mockResolvedValue(undefined),
      timeoutMs: 5000,
      logger: vi.fn(),
      exit: exitNormal,
    });

    await fastShutdown('SIGINT');
    expect(exitNormal).toHaveBeenCalledWith(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('real HTTP server allows active request to finish, flips /ready to 503, and closes DB cleanly', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    mockMongoReadyState(1);

    const testApp = createApp();
    let releaseRequest;

    const slowApp = express();
    slowApp.use((req, res, next) => {
      if (req.path === '/slow-inflight') {
        releaseRequest = () => {
          res.status(200).json({ done: true });
        };
        return;
      }
      return testApp(req, res, next);
    });

    const server = await new Promise((resolve) => {
      const s = slowApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();

    const scheduler = startRenewalAlertScheduler({
      intervalMs: 60_000,
      runJob: vi.fn(),
    });
    const closeDb = vi.fn().mockResolvedValue(undefined);
    const exit = vi.fn();

    const shutdown = createGracefulShutdown({
      server,
      appInstance: testApp,
      stopScheduler: () => stopRenewalAlertScheduler({ waitForIdle: true }),
      closeDb,
      timeoutMs: 3000,
      logger: vi.fn(),
      exit,
    });

    const healthBefore = await new Promise((resolve, reject) => {
      const req = http.get(
        `http://127.0.0.1:${port}/health`,
        { agent: false },
        (res) => {
          let body = '';
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
        },
      );
      req.on('error', reject);
    });
    expect(healthBefore.status).toBe(200);

    const slowReqPromise = new Promise((resolve, reject) => {
      const req = http.get(
        `http://127.0.0.1:${port}/slow-inflight`,
        { agent: false },
        (res) => {
          let body = '';
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
        },
      );
      req.on('error', reject);
    });

    await vi.waitFor(() => {
      expect(typeof releaseRequest).toBe('function');
    });

    const shutdownPromise = shutdown('SIGTERM');
    expect(testApp.locals.isShuttingDown).toBe(true);

    const readyDuringShutdown = await request(testApp).get('/ready');
    expect(readyDuringShutdown.status).toBe(503);
    expect(readyDuringShutdown.body.status).toBe('shutting_down');

    releaseRequest();
    const slowResult = await slowReqPromise;
    expect(slowResult).toEqual({ status: 200, body: { done: true } });

    const code = await shutdownPromise;
    expect(code).toBe(0);
    expect(scheduler.getState().running).toBe(false);
    expect(server.listening).toBe(false);
    expect(closeDb).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });
});
