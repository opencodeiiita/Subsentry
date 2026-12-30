import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import app from '../src/app.js';
import { Subscription } from '../src/models/Subscription.js';
import { UserPreference } from '../src/models/UserPreference.js';
import { startDb, stopDb } from './helpers/testDb.js';

const USER_A = 'user_pref_alice';
const USER_B = 'user_pref_bob';
const tokens = {};

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(publicKey));
  vi.stubEnv('CLERK_SECRET_KEY', undefined);
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  vi.stubEnv('CLERK_CLOCK_SKEW_MS', '5000');
  await startDb();

  const now = Math.floor(Date.now() / 1000);
  const sign = (sub) =>
    new SignJWT({ azp: 'http://localhost:3000' })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
      .setIssuer('https://clerk.example.com')
      .setSubject(sub)
      .setIssuedAt(now - 60)
      .setExpirationTime(now + 600)
      .sign(privateKey);

  tokens[USER_A] = await sign(USER_A);
  tokens[USER_B] = await sign(USER_B);
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await stopDb();
});

beforeEach(async () => {
  await Promise.all([Subscription.deleteMany({}), UserPreference.deleteMany({})]);
});

const authReq = (method, path, user = USER_A) =>
  request(app)[method](path).set('Authorization', `Bearer ${tokens[user]}`);

describe('User displayCurrency preferences & CSV/JSON export', () => {
  it('requires authentication on /api/preferences and /api/subscriptions/export', async () => {
    await request(app).get('/api/preferences').expect(401);
    await request(app).patch('/api/preferences').send({ displayCurrency: 'INR' }).expect(401);
    await request(app).get('/api/subscriptions/export?format=csv').expect(401);
  });

  it('defaults displayCurrency to USD, persists updates per user, and rejects invalid currencies', async () => {
    const initial = await authReq('get', '/api/preferences', USER_A).expect(200);
    expect(initial.body).toEqual({ displayCurrency: 'USD' });

    const updated = await authReq('patch', '/api/preferences', USER_A)
      .send({ displayCurrency: 'inr' })
      .expect(200);
    expect(updated.body).toEqual({ displayCurrency: 'INR' });

    const persisted = await authReq('get', '/api/preferences', USER_A).expect(200);
    expect(persisted.body).toEqual({ displayCurrency: 'INR' });

    // User B remains isolated at USD
    const bobPref = await authReq('get', '/api/preferences', USER_B).expect(200);
    expect(bobPref.body).toEqual({ displayCurrency: 'USD' });

    // Rejects unsupported or empty currencies with 400
    await authReq('patch', '/api/preferences', USER_A)
      .send({ displayCurrency: 'XYZ' })
      .expect(400);
    await authReq('patch', '/api/preferences', USER_A)
      .send({ displayCurrency: '' })
      .expect(400);
  });

  it('exports strictly scoped CSV with formula injection neutralization and proper headers', async () => {
    await Subscription.create([
      {
        userId: USER_A,
        name: '=cmd|"/C calc"!A0',
        amount: 199,
        currency: 'INR',
        billingCycle: 'monthly',
        category: 'productivity',
        renewalDate: new Date('2030-02-01T00:00:00.000Z'),
        status: 'active',
      },
      {
        userId: USER_A,
        name: '+SUM(1,2)',
        amount: 15,
        currency: 'USD',
        billingCycle: 'monthly',
        category: 'entertainment',
        renewalDate: new Date('2030-03-01T00:00:00.000Z'),
        status: 'active',
      },
      {
        userId: USER_A,
        name: '-2+3',
        amount: 5,
        currency: 'EUR',
        billingCycle: 'weekly',
        category: 'other',
        renewalDate: new Date('2030-04-01T00:00:00.000Z'),
        status: 'active',
      },
      {
        userId: USER_A,
        name: '@HYPERLINK("https://evil.example","Click")',
        amount: 10,
        currency: 'GBP',
        billingCycle: 'yearly',
        category: 'finance',
        renewalDate: new Date('2030-05-01T00:00:00.000Z'),
        status: 'active',
      },
      {
        userId: USER_B,
        name: 'SECRET_BOB_ONLY_SUB',
        amount: 999,
        currency: 'USD',
        billingCycle: 'yearly',
        category: 'other',
        renewalDate: new Date('2030-06-01T00:00:00.000Z'),
        status: 'active',
      },
    ]);

    const res = await authReq('get', '/api/subscriptions/export?format=csv', USER_A).expect(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    expect(res.headers['content-disposition']).toBe('attachment; filename="subscriptions.csv"');

    const lines = res.text.trim().split(/\r?\n/);
    expect(lines).toHaveLength(5); // header + 4 Alice rows
    expect(res.text).not.toContain('SECRET_BOB_ONLY_SUB');
    expect(lines[1]).toContain('"\'=cmd|""/C calc""!A0"');
    expect(lines[2]).toContain("'+SUM(1,2)");
    expect(lines[3]).toContain("'-2+3");
    expect(lines[4]).toContain('"\'@HYPERLINK(""https://evil.example"",""Click"")"');
  });

  it('exports strictly scoped JSON and rejects unsupported export formats with 400', async () => {
    await Subscription.create([
      {
        userId: USER_A,
        name: 'Notion Plus',
        amount: 10,
        currency: 'USD',
        billingCycle: 'monthly',
        category: 'productivity',
        renewalDate: new Date('2030-02-15T00:00:00.000Z'),
        status: 'active',
      },
      {
        userId: USER_B,
        name: 'Bob Private Tool',
        amount: 50,
        currency: 'USD',
        billingCycle: 'monthly',
        category: 'productivity',
        renewalDate: new Date('2030-02-15T00:00:00.000Z'),
        status: 'active',
      },
    ]);

    const jsonRes = await authReq('get', '/api/subscriptions/export?format=json', USER_A).expect(200);
    expect(jsonRes.headers['content-type']).toMatch(/application\/json/);
    expect(jsonRes.headers['content-disposition']).toBe('attachment; filename="subscriptions.json"');

    const parsed = JSON.parse(jsonRes.text);
    expect(parsed.count).toBe(1);
    expect(parsed.subscriptions).toHaveLength(1);
    expect(parsed.subscriptions[0].name).toBe('Notion Plus');
    expect(parsed.subscriptions[0].userId).toBe(USER_A);

    await authReq('get', '/api/subscriptions/export?format=xml', USER_A).expect(400);
  });
});
