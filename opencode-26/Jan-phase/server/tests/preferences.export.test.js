import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import app from '../src/app.js';
import { Subscription } from '../src/models/Subscription.js';
import { UserPreference } from '../src/models/UserPreference.js';
import { startDb, stopDb } from './helpers/testDb.js';

const A = 'user_alice';
const B = 'user_bob';
const tokens = {};

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(publicKey));
  vi.stubEnv('CLERK_SECRET_KEY', undefined);
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  vi.stubEnv('CLERK_CLOCK_SKEW_MS', '5000');
  vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'ab'.repeat(32));
  vi.stubEnv('TOKEN_ENCRYPTION_KEY_PREVIOUS', undefined);
  await startDb();

  const now = Math.floor(Date.now() / 1000);
  const sign = (user) => new SignJWT({ azp: 'http://localhost:3000' })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
    .setIssuer('https://clerk.example.com')
    .setSubject(user)
    .setIssuedAt(now - 120)
    .setExpirationTime(now + 600)
    .sign(privateKey);
  tokens[A] = await sign(A);
  tokens[B] = await sign(B);
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await stopDb();
});

beforeEach(async () => {
  await Promise.all([Subscription.deleteMany({}), UserPreference.deleteMany({})]);
});

const asUser = (user = A) => (method, path) =>
  request(app)[method](path).set('Authorization', 'Bearer ' + tokens[user]);

describe('display currency preferences', () => {
  it('falls back to USD when nothing is stored', async () => {
    const { body } = await asUser()('get', '/api/preferences').expect(200);
    expect(body.preferences.displayCurrency).toBe('USD');
  });

  it('persists the chosen currency and reads it back', async () => {
    const api = asUser();
    await api('patch', '/api/preferences').send({ displayCurrency: 'INR' }).expect(200);
    const { body } = await api('get', '/api/preferences').expect(200);
    expect(body.preferences.displayCurrency).toBe('INR');
    expect(await UserPreference.countDocuments({ userId: A })).toBe(1);
  });

  it('accepts a lower-case currency and stores it upper-case', async () => {
    await asUser()('patch', '/api/preferences').send({ displayCurrency: ' eur ' }).expect(200);
    const stored = await UserPreference.findOne({ userId: A }).lean();
    expect(stored.displayCurrency).toBe('EUR');
  });

  it('rejects an unsupported currency without storing anything', async () => {
    const { body } = await asUser()('patch', '/api/preferences')
      .send({ displayCurrency: 'XYZ' })
      .expect(400);
    expect(body.message).toMatch(/unsupported/i);
    expect(await UserPreference.countDocuments({})).toBe(0);
  });

  it('never changes another account preferences', async () => {
    await asUser(A)('patch', '/api/preferences').send({ displayCurrency: 'INR' }).expect(200);
    await asUser(B)('patch', '/api/preferences').send({ displayCurrency: 'GBP' }).expect(200);

    const a = await asUser(A)('get', '/api/preferences').expect(200);
    const b = await asUser(B)('get', '/api/preferences').expect(200);
    expect(a.body.preferences.displayCurrency).toBe('INR');
    expect(b.body.preferences.displayCurrency).toBe('GBP');
  });

  it('requires authentication', async () => {
    await request(app).get('/api/preferences').expect(401);
    await request(app).patch('/api/preferences').send({ displayCurrency: 'INR' }).expect(401);
  });
});

describe('subscription export', () => {
  const seed = async (userId, name, amount) => {
    await Subscription.create({
      userId,
      name,
      amount,
      currency: 'USD',
      billingCycle: 'monthly',
      renewalDate: new Date('2030-03-01T00:00:00.000Z'),
    });
  };

  it('exports only the signed-in user rows as CSV', async () => {
    await seed(A, 'Music', 12);
    await seed(B, 'Other', 99);

    const res = await asUser(A)('get', '/api/subscriptions/export?format=csv').expect(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="subscriptions-\d{4}-\d{2}-\d{2}\.csv"/);

    const lines = res.text.trim().split('\n');
    expect(lines[0]).toBe('name,amount,currency,billingCycle,category,renewalDate,status');
    expect(lines).toHaveLength(2);
    expect(lines[1].startsWith('Music,12,USD,monthly,')).toBe(true);
    expect(res.text).not.toContain('Other');
  });

  it('neutralises spreadsheet formulas in CSV cells', async () => {
    await seed(A, '=HYPERLINK("http://evil.test")', 5);
    await seed(A, '+SUM(1,2)', 6);
    await seed(A, '-1+1', 7);
    await seed(A, '@cmd', 8);

    const res = await asUser(A)('get', '/api/subscriptions/export?format=csv').expect(200);
    expect(res.text).toContain(`"'=HYPERLINK(""http://evil.test"")"`);
    expect(res.text).toContain("'+SUM(1,2)");
    expect(res.text).toContain("'-1+1");
    expect(res.text).toContain("'@cmd");
    expect(res.text).not.toMatch(/(^|\n)=HYPERLINK/);
  });

  it('exports the same rows as JSON', async () => {
    await seed(A, 'Music', 12);
    await seed(B, 'Other', 99);

    const res = await asUser(A)('get', '/api/subscriptions/export?format=json').expect(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    const rows = JSON.parse(res.text);
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe('Music');
    expect(rows[0].amount).toBe(12);
  });

  it('rejects an unsupported format', async () => {
    const { body } = await asUser(A)('get', '/api/subscriptions/export?format=xlsx').expect(400);
    expect(body.message).toMatch(/unsupported export format/i);
  });

  it('requires authentication', async () => {
    await request(app).get('/api/subscriptions/export?format=csv').expect(401);
  });
});
