import request from 'supertest';
import { describe, expect, it } from 'vitest';
import app from '../src/app.js';

describe('SubSentry API baseline smoke tests', () => {
  it('GET / returns 200 and health text without MongoDB', async () => {
    const res = await request(app).get('/');

    expect(res.status).toBe(200);
    expect(res.text).toBe('SubSentry API running');
    expect(res.headers['access-control-allow-origin']).toBe('*');
  });

  it('GET / ignores x-user-id and rejects forged Bearer headers', async () => {
    const headerRes = await request(app)
      .get('/')
      .set('x-user-id', 'test-user-123');
    expect(headerRes.status).toBe(200);

    const payload = Buffer.from(JSON.stringify({ sub: 'user_test_1' })).toString('base64url');
    const bearerRes = await request(app)
      .get('/')
      .set('Authorization', `Bearer header.${payload}.sig`);
    expect(bearerRes.status).toBe(401);
  });

  it('protected routes return 401 when unauthenticated', async () => {
    const res = await request(app).get('/api/subscriptions');

    expect(res.status).toBe(401);
    expect(res.body).toEqual({
      success: false,
      message: 'Unauthorized',
      error: 'Authentication required',
    });
  });

  it('returns 404 for unknown routes', async () => {
    const res = await request(app).get('/api/does-not-exist');

    expect(res.status).toBe(404);
  });
});
