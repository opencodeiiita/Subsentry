import { describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';

describe('Server health & auth smoke tests', () => {
  it('GET / returns 200 and health status without a live MongoDB connection', async () => {
    const res = await request(app).get('/');

    expect(res.status).toBe(200);
    expect(res.text).toBe('SubSentry API running');
  });

  it('GET /api/subscriptions returns 401 when unauthenticated', async () => {
    const res = await request(app).get('/api/subscriptions');

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ message: 'Unauthorized' });
  });
});
