import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

let app;

beforeAll(async () => {
  vi.stubEnv('MONGO_URI', '');
  vi.spyOn(mongoose, 'connect').mockImplementation(() => {
    throw new Error('Health tests must not connect to MongoDB');
  });
  app = (await import('../src/app.js')).default;
});

afterEach(() => {
  expect(mongoose.connect).not.toHaveBeenCalled();
  expect(mongoose.connection.readyState).toBe(0);
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('API health', () => {
  it('serves GET / without authentication, credentials, or a database', async () => {
    await request(app)
      .get('/')
      .expect(200)
      .expect('SubSentry API running');
  });

  it('returns 404 for an unknown route without accessing a database', async () => {
    await request(app).get('/not-a-real-route').expect(404);
  });
});
