
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';

describe('Protected API routes', () => {
  const protectedRoutes = [
    { method: 'get', path: '/api/subscriptions' },
    { method: 'get', path: '/api/analytics/overview' },
    { method: 'get', path: '/api/alerts/rules' },
    { method: 'get', path: '/api/gmail/status' },
  ];

  it.each(protectedRoutes)(
    'should return 401 for unauthenticated GET $path',
    async ({ method, path }) => {
      const response = await request(app)[method](path);

      expect(response.status).toBe(401);
      expect(response.body).toEqual({
        message: 'Unauthorized',
      });
    }
  );

  it.each(protectedRoutes)(
    'should reject fake x-user-id for GET $path',
    async ({ method, path }) => {
      const response = await request(app)
        [method](path)
        .set('x-user-id', 'fake-user-123');

      expect(response.status).toBe(401);
      expect(response.body).toEqual({
        message: 'Unauthorized',
      });
    }
  );
});
