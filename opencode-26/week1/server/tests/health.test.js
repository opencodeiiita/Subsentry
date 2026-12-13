import request from 'supertest';
import { describe, expect, it } from 'vitest';
import app from '../src/app.js';

describe('Server health smoke test', () => {
  it('GET / returns 200 and running message without a live DB connection', async () => {
    const res = await request(app).get('/');

    expect(res.status).toBe(200);
    expect(res.text).toBe('SubSentry API running');
  });

  it('returns 404 for unknown routes', async () => {
    const res = await request(app).get('/api/__nonexistent__');

    expect(res.status).toBe(404);
  });
});
