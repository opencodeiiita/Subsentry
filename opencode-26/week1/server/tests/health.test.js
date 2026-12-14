import request from 'supertest';
import { describe, expect, it } from 'vitest';

// Import app.js, not server.js: server.js connects to MongoDB and opens a port.
import app from '../src/app.js';

describe('health check', () => {
  it('GET / returns 200 without a database connection', async () => {
    const res = await request(app).get('/');

    expect(res.status).toBe(200);
    expect(res.text).toBe('SubSentry API running');
  });
});

describe('auth guard', () => {
  it('GET /api/subscriptions returns 401 without credentials', async () => {
    const res = await request(app).get('/api/subscriptions');

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ message: 'Unauthorized' });
  });
});
