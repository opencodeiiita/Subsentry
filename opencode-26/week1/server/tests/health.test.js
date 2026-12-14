import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';

describe('Health check', () => {
  it('GET / returns 200 without a live MongoDB connection', async () => {
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
    expect(res.text).toBe('SubSentry API running');
  });
});