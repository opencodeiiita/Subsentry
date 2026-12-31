import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import app from '../src/app.js';
import { Subscription } from '../src/models/Subscription.js';
import { UserPreference } from '../src/models/UserPreference.js';
import { startDb, stopDb } from './helpers/testDb.js';

const A = 'user_preferences_alice';
const B = 'user_preferences_bob';
const tokens = {};
const user = (method, path, owner = A) => request(app)[method](path)
  .set('Authorization', 'Bearer ' + tokens[owner]);

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(publicKey));
  vi.stubEnv('CLERK_SECRET_KEY', undefined);
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  const now = Math.floor(Date.now()/1000);
  for (const id of [A, B]) {
    tokens[id] = await new SignJWT({ azp: 'http://localhost:3000' })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
      .setIssuer('https://clerk.example.com').setSubject(id)
      .setIssuedAt(now - 30).setExpirationTime(now + 600).sign(privateKey);
  }
  await startDb();
}, 120_000);
afterAll(async () => { await stopDb(); vi.unstubAllEnvs(); });
beforeEach(async () => { await Promise.all([Subscription.deleteMany({}), UserPreference.deleteMany({})]); });

describe('preferences', () => {
  it('defaults to USD, persists and isolates authenticated users', async () => {
    await request(app).get('/api/preferences').expect(401);
    await request(app).patch('/api/preferences').send({ displayCurrency: 'INR' }).expect(401);
    expect((await user('get', '/api/preferences').expect(200)).body).toEqual({ displayCurrency: 'USD' });
    await user('patch', '/api/preferences').send({ displayCurrency: 'INR', userId: B }).expect(200);
    expect((await user('get', '/api/preferences').expect(200)).body).toEqual({ displayCurrency: 'INR' });
    expect((await user('get', '/api/preferences', B).expect(200)).body).toEqual({ displayCurrency: 'USD' });
    await user('patch', '/api/preferences').send({ displayCurrency: 'EUR' }).expect(200);
    expect(await UserPreference.countDocuments({ userId: A })).toBe(1);
  });
  it.each([{}, { displayCurrency: 'constructor' }, { displayCurrency: 'XXX' }, { displayCurrency: ['USD'] }, { displayCurrency: 'inr' }])('rejects invalid input %j', async body => {
    await user('patch', '/api/preferences').send(body).expect(400);
    expect(await UserPreference.countDocuments()).toBe(0);
  });
});
describe('subscription export', () => {
  const plan = { amount: 4, billingCycle: 'monthly', renewalDate: '2030-04-01' };
  it('requires authentication and a supported scalar format', async () => {
    await request(app).get('/api/subscriptions/export?format=csv').expect(401);
    for (const query of ['', '?format=xml', '?format=csv&format=json']) {
      await user('get', '/api/subscriptions/export' + query).expect(400);
    }
  });
  it('exports only caller-owned data in JSON, without internal IDs', async () => {
    await Subscription.create([{ ...plan, userId: A, name: 'Mine' }, { ...plan, userId: B, name: 'Private' }]);
    const res = await user('get', '/api/subscriptions/export?format=json&userId=' + B).expect(200);
    expect(res.headers['content-disposition']).toContain('subscriptions.json');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual([expect.objectContaining({ name: 'Mine', amount: 4 })]);
    expect(res.body[0]).not.toHaveProperty('userId');
    expect(res.body[0]).not.toHaveProperty('_id');
  });
  it('escapes quotes, newlines and CSV formulas, without changing original data', async () => {
    const names = ['=1+1', '+SUM(1)', '-2+1', '@SUM(1)', '  =2', 'He said "hello",\nworld'];
    await Subscription.create(names.map(name => ({ ...plan, userId: A, name })));
    await Subscription.create({ ...plan, userId: B, name: 'Private' });
    const res = await user('get', '/api/subscriptions/export?format=csv').expect(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain('subscriptions.csv');
    for (const name of names.slice(0, 5)) expect(res.text).toContain('"' + "'" + name.trim() + '"');
    expect(res.text).toContain('"He said ""hello"",\nworld"');
    expect(res.text).not.toContain('Private');
    expect(await Subscription.countDocuments({ userId: A })).toBe(names.length);
  });
  it('provides a header-only CSV for an empty account', async () => {
    const res = await user('get', '/api/subscriptions/export?format=csv').expect(200);
    expect(res.text.split('\r\n')).toHaveLength(2);
  });
});
