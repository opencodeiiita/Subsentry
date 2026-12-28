import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';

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
