import request from 'supertest';
import { describe, expect, it } from 'vitest';
import app from '../src/app.js';

describe('SubSentry API health check', () => {
  it('GET / returns 200 and running message without a database connection', async () => {
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
    expect(res.text).toBe('SubSentry API running');
  });
});
