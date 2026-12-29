import { describe, it, expect, vi, afterEach } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import app from '../src/app.js';
import { shutdownServer } from '../src/server.js';
import { startRenewalAlertJob, stopRenewalAlertJob } from '../src/jobs/renewalAlertJob.js';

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

describe('health and readiness probes (#552)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.READY_TIMEOUT_MS;
  });

  it('GET /health is liveness only: ok even with no database', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(typeof res.body.uptime).toBe('number');
    expect(res.body.timestamp).toBeTruthy();
  });

  it('GET /ready is 503 when MongoDB is disconnected', async () => {
    const res = await request(app).get('/ready');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'not_ready', database: 'disconnected' });
  });

  it('GET /ready is 200 only when the database answers a ping', async () => {
    vi.spyOn(mongoose.connection, 'readyState', 'get').mockReturnValue(1);
    mongoose.connection.db = { admin: () => ({ ping: async () => ({ ok: 1 }) }) };
    const res = await request(app).get('/ready');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ready', database: 'connected' });
    mongoose.connection.db = undefined;
  });

  it('GET /ready is 503 when the ping fails or times out', async () => {
    vi.spyOn(mongoose.connection, 'readyState', 'get').mockReturnValue(1);
    mongoose.connection.db = {
      admin: () => ({
        ping: () => new Promise(() => {}), // never answers
      }),
    };
    process.env.READY_TIMEOUT_MS = '50';
    const res = await request(app).get('/ready');
    expect(res.status).toBe(503);
    expect(res.body.status).toBe('not_ready');
    mongoose.connection.db = undefined;
  });
});

describe('structured logging and request ids (#552)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('echoes a safe incoming x-request-id and logs one JSON line', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const res = await request(app).get('/health').set('x-request-id', 'trace-123');
    expect(res.headers['x-request-id']).toBe('trace-123');
    const lines = log.mock.calls.map(([line]) => JSON.parse(line));
    const entry = lines.find((line) => line.event === 'http_request');
    expect(entry).toMatchObject({
      level: 'info',
      requestId: 'trace-123',
      method: 'GET',
      path: '/health',
      status: 200,
    });
    expect(typeof entry.durationMs).toBe('number');
    expect(entry.timestamp).toBeTruthy();
  });

  it('replaces an unsafe x-request-id instead of reflecting it', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const res = await request(app)
      .get('/health')
      .set('x-request-id', 'bad id with spaces and "quotes"');
    expect(res.headers['x-request-id']).not.toContain('bad id');
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('does not log query strings', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await request(app).get('/health?token=should-not-appear');
    const output = log.mock.calls.flat().join('\n');
    expect(output).not.toContain('should-not-appear');
  });
});

describe('graceful shutdown and renewal job (#552)', () => {
  afterEach(() => {
    stopRenewalAlertJob();
    vi.restoreAllMocks();
  });

  it('stops the job, closes the server, then disconnects MongoDB, once', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const order = [];
    const server = {
      close: (cb) => {
        order.push('server.close');
        cb();
      },
      closeIdleConnections: () => order.push('closeIdleConnections'),
      closeAllConnections: () => order.push('closeAllConnections'),
    };
    const deps = {
      server,
      stopJob: () => order.push('stopJob'),
      disconnect: async () => order.push('disconnect'),
      timeoutMs: 1000,
    };
    const first = shutdownServer('SIGTERM', deps);
    const second = shutdownServer('SIGINT', deps);
    expect(second).toBe(first); // idempotent: no racing second shutdown
    await first;
    expect(order).toEqual(['stopJob', 'server.close', 'closeIdleConnections', 'disconnect']);
  });

  it('renewal job start is idempotent and stop reports whether it ran', () => {
    const timer = startRenewalAlertJob(60_000);
    expect(startRenewalAlertJob(60_000)).toBe(timer);
    expect(stopRenewalAlertJob()).toBe(true);
    expect(stopRenewalAlertJob()).toBe(false);
  });
});
