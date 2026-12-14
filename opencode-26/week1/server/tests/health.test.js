import { describe, it, expect } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import app from '../src/app.js';

describe('GET /', () => {
  it('returns 200 with the API banner', async () => {
    const res = await request(app).get('/');

    expect(res.status).toBe(200);
    expect(res.text).toBe('SubSentry API running');
  });

  it('works without a MongoDB connection', async () => {
    // 0 = disconnected: importing the app must not open a DB connection.
    expect(mongoose.connection.readyState).toBe(0);

    const res = await request(app).get('/');
    expect(res.status).toBe(200);
  });

  it('returns 404 for an unknown route', async () => {
    const res = await request(app).get('/definitely-not-a-route');

    expect(res.status).toBe(404);
  });
});
