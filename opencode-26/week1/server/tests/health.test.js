import request from 'supertest';
import { it } from 'vitest';
import app from '../src/app.js';

it('GET / returns the API health message without MongoDB', async () => {
  await request(app)
    .get('/')
    .expect(200)
    .expect('SubSentry API running');
});
