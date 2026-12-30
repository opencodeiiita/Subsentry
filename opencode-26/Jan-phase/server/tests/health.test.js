import { EventEmitter } from 'node:events';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../src/app.js';
import { createGracefulShutdown, registerShutdownSignals } from '../src/server.js';

function mockMongooseReadyState(value) {
  const connection = mongoose.connection;
  const hadOwn = Object.prototype.hasOwnProperty.call(connection, 'readyState');
  const originalDescriptor = hadOwn ? Object.getOwnPropertyDescriptor(connection, 'readyState') : null;

  Object.defineProperty(connection, 'readyState', {
    configurable: true,
    get: () => value,
  });

  return () => {
    if (hadOwn && originalDescriptor) {
      Object.defineProperty(connection, 'readyState', originalDescriptor);
    } else {
      delete connection.readyState;
    }
  };
}

afterEach(() => {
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

describe('health and readiness probes', () => {
  it('GET /health returns 200 quickly without touching MongoDB', async () => {
    const restore = mockMongooseReadyState(0);
    try {
      const res = await request(app).get('/health');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
      expect(typeof res.body.uptime).toBe('number');
    } finally {
      restore();
    }
  });

  it('GET /ready returns 200 when MongoDB is connected', async () => {
    const restore = mockMongooseReadyState(1);
    try {
      const res = await request(app).get('/ready');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'ready', database: 'connected' });
    } finally {
      restore();
    }
  });

  it('GET /ready returns 503 when MongoDB is disconnected or connecting', async () => {
    for (const state of [0, 2]) {
      const restore = mockMongooseReadyState(state);
      try {
        const res = await request(app).get('/ready');
        expect(res.status).toBe(503);
        expect(res.body).toEqual({ status: 'not_ready', database: 'disconnected' });
      } finally {
        restore();
      }
    }
  });
});

describe('request correlation and structured logging', () => {
  it('echoes a safe incoming X-Request-Id header', async () => {
    const res = await request(app).get('/health').set('X-Request-Id', 'client-req-123');
    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).toBe('client-req-123');
  });

  it('generates a UUID X-Request-Id when the client does not send one', async () => {
    const res = await request(app).get('/health');
    expect(res.headers['x-request-id']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );
  });

  it('replaces an unsafe incoming X-Request-Id with a generated one', async () => {
    const res = await request(app).get('/health').set('X-Request-Id', 'unsafe id with spaces');
    expect(res.headers['x-request-id']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );
  });

  it('emits one structured JSON completion log without leaking sensitive headers', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const res = await request(app)
      .get('/health')
      .set('Authorization', 'Bearer super-secret-token')
      .set('X-Request-Id', 'log-test-123');
    await new Promise((resolve) => setImmediate(resolve));

    const entries = logSpy.mock.calls
      .map(([line]) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    const entry = entries.find((line) => line.msg === 'request completed' && line.requestId === 'log-test-123');

    expect(res.headers['x-request-id']).toBe('log-test-123');
    expect(entry).toMatchObject({
      level: 'info',
      requestId: 'log-test-123',
      method: 'GET',
      path: '/health',
      statusCode: 200,
    });
    expect(JSON.stringify(entry)).not.toContain('super-secret-token');
    expect(entry).not.toHaveProperty('headers');
    expect(entry).not.toHaveProperty('body');
  });
});

describe('graceful shutdown', () => {
  const createLogger = () => ({ log: vi.fn(), error: vi.fn() });

  it('closes the server, stops the scheduler and closes the database once, even if called twice', async () => {
    const order = [];
    const server = {
      close: vi.fn((callback) => {
        order.push('server.close');
        callback();
      }),
      closeIdleConnections: vi.fn(),
      closeAllConnections: vi.fn(),
    };
    const stopScheduler = vi.fn(async () => {
      order.push('scheduler.stop');
    });
    const closeDatabase = vi.fn(async () => {
      order.push('database.close');
    });
    const exit = vi.fn();
    const logger = createLogger();

    const shutdown = createGracefulShutdown({
      server,
      stopScheduler,
      closeDatabase,
      exit,
      logger,
      timeoutMs: 1000,
    });

    const first = shutdown('SIGTERM');
    const second = shutdown('SIGINT');
    expect(second).toBe(first);
    await expect(first).resolves.toBe(true);

    expect(server.close).toHaveBeenCalledTimes(1);
    expect(server.closeIdleConnections).toHaveBeenCalledTimes(1);
    expect(stopScheduler).toHaveBeenCalledTimes(1);
    expect(closeDatabase).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    expect(order).toEqual(['server.close', 'scheduler.stop', 'database.close']);
    expect(logger.log).toHaveBeenCalled();
  });

  it('uses a bounded timeout and exits with failure code when cleanup hangs', async () => {
    const server = {
      close: vi.fn(() => {}),
      closeIdleConnections: vi.fn(),
      closeAllConnections: vi.fn(),
    };
    const stopScheduler = vi.fn(async () => {});
    const closeDatabase = vi.fn(async () => {});
    const exit = vi.fn();
    const logger = createLogger();

    const shutdown = createGracefulShutdown({
      server,
      stopScheduler,
      closeDatabase,
      exit,
      logger,
      timeoutMs: 20,
    });

    await expect(shutdown('SIGTERM')).resolves.toBe(false);
    expect(server.closeAllConnections).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(logger.error).toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('registers SIGTERM and SIGINT handlers and forwards the signal name', () => {
    const proc = new EventEmitter();
    const shutdown = vi.fn(async () => true);

    const unregister = registerShutdownSignals(shutdown, proc);
    proc.emit('SIGTERM');
    proc.emit('SIGINT');

    expect(shutdown).toHaveBeenNthCalledWith(1, 'SIGTERM');
    expect(shutdown).toHaveBeenNthCalledWith(2, 'SIGINT');

    unregister();
    proc.emit('SIGTERM');
    expect(shutdown).toHaveBeenCalledTimes(2);
  });
});
