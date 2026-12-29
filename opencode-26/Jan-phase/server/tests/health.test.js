import { afterEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../src/app.js';
import { createGracefulShutdown } from '../src/server.js';
import {
  startRenewalAlertScheduler,
  stopRenewalAlertScheduler,
} from '../src/jobs/renewalAlertJob.js';

const setReadyState = (state) => {
  const prev = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
  Object.defineProperty(mongoose.connection, 'readyState', {
    configurable: true,
    writable: true,
    value: state,
  });
  return () => {
    if (prev) Object.defineProperty(mongoose.connection, 'readyState', prev);
    else delete mongoose.connection.readyState;
  };
};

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

describe('Readiness, correlation ID logging & graceful shutdown', () => {
  let restoreReadyState = null;

  afterEach(async () => {
    restoreReadyState?.();
    restoreReadyState = null;
    await stopRenewalAlertScheduler();
  });

  it('GET /health returns 200 without requiring DB', async () => {
    restoreReadyState = setReadyState(0);
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });

  it('GET /ready returns 200 when connected and 503 immediately when disconnected/connecting', async () => {
    restoreReadyState = setReadyState(1);
    const okRes = await request(app).get('/ready');
    expect(okRes.status).toBe(200);
    expect(okRes.body).toMatchObject({ status: 'ready', db: { state: 'connected', readyState: 1 } });

    for (const [state, label] of [[0, 'disconnected'], [2, 'connecting']]) {
      restoreReadyState();
      restoreReadyState = setReadyState(state);
      const start = Date.now();
      const errRes = await request(app).get('/ready');
      expect(errRes.status).toBe(503);
      expect(Date.now() - start).toBeLessThan(200);
      expect(errRes.body).toMatchObject({ status: 'not_ready', db: { state: label, readyState: state } });
    }
  });

  it('generates and propagates X-Request-Id and logs JSON without secrets or query PII', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const autoRes = await request(app).get('/health');
    expect(autoRes.headers['x-request-id']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );

    const customRes = await request(app)
      .get('/health?token=secret-query&email=user@example.com')
      .set('X-Request-Id', 'req-trace-123')
      .set('Authorization', 'Bearer secret-bearer-jwt');

    expect(customRes.headers['x-request-id']).toBe('req-trace-123');
    const line = logSpy.mock.calls.map((c) => String(c[0])).find((s) => s.includes('req-trace-123'));
    expect(line).toBeDefined();
    expect(JSON.parse(line)).toMatchObject({
      level: 'info',
      requestId: 'req-trace-123',
      method: 'GET',
      path: '/health',
      statusCode: 200,
    });
    expect(line).not.toContain('secret-bearer-jwt');
    expect(line).not.toContain('secret-query');
    expect(line).not.toContain('user@example.com');
  });

  it('starts/stops renewalAlertJob timer and runs shutdown idempotently across signals', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const t1 = startRenewalAlertScheduler(60000);
    const t2 = startRenewalAlertScheduler(60000);
    expect(t2).toBe(t1);
    await stopRenewalAlertScheduler();

    const stopScheduler = vi.fn(async () => {});
    const disconnectDb = vi.fn(async () => {});
    const close = vi.fn((cb) => cb());
    const exit = vi.fn();

    const shutdown = createGracefulShutdown({
      server: { close, closeIdleConnections: vi.fn() },
      stopScheduler,
      disconnectDb,
      timeoutMs: 1000,
      exit,
    });

    const p1 = shutdown('SIGTERM');
    const p2 = shutdown('SIGINT');
    expect(p1).toBe(p2);
    expect(await p1).toBe(0);

    expect(stopScheduler).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(disconnectDb).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('exits with code 1 on bounded timeout fallback when server hangs', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const exit = vi.fn();
    const shutdown = createGracefulShutdown({
      server: { close: () => {} },
      stopScheduler: vi.fn(async () => {}),
      disconnectDb: vi.fn(async () => {}),
      timeoutMs: 25,
      exit,
    });

    void shutdown('SIGTERM');
    await vi.waitFor(() => {
      expect(exit).toHaveBeenCalledWith(1);
    });
  });
});
