import request from 'supertest';
import { describe, expect, it } from 'vitest';

import app from '../src/app.js';

describe('API health', () => {
  it('GET / returns 200 without a database connection', async () => {
    const res = await request(app).get('/');

    expect(res.status).toBe(200);
    expect(res.text).toBe('SubSentry API running');
  });

  it('returns 404 for an unknown route', async () => {
    const res = await request(app).get('/this-route-does-not-exist');

    expect(res.status).toBe(404);
  });

  it('rejects protected routes with 401 when no user is attached', async () => {
    const res = await request(app).get('/api/subscriptions');

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ message: 'Unauthorized' });
  });
});
