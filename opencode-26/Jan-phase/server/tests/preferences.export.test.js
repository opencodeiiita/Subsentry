import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import app from '../src/app.js';
import { Subscription } from '../src/models/Subscription.js';
import { UserPreference } from '../src/models/UserPreference.js';
import { startDb, stopDb } from './helpers/testDb.js';

const A = 'user_preference_a';
const B = 'user_preference_b';
const PREFS = '/api/preferences';
const EXPORT = '/api/subscriptions/export';
const tokens = {};
const plan = { amount: 12.75, name: 'Music', currency: 'INR', billingCycle: 'monthly', renewalDate: '2030-03-01' };

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const other = await generateKeyPair('RS256');
  vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(publicKey));
  vi.stubEnv('CLERK_SECRET_KEY', undefined);
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  vi.stubEnv('CLERK_ISSUER', 'https://clerk.example.com');
  const sign = (sub, key) => new SignJWT({ azp: 'http://localhost:3000' })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
    .setIssuer('https://clerk.example.com')
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(key);
  tokens[A] = await sign(A, privateKey);
  tokens[B] = await sign(B, privateKey);
  tokens.forged = await sign(A, other.privateKey);

  await startDb();
  await UserPreference.init();
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await stopDb();
});

beforeEach(async () => {
  await Promise.all([UserPreference.deleteMany({}), Subscription.deleteMany({})]);
});

const asUser = (method, path, user = A) =>
  request(app)[method](path).set('Authorization', 'Bearer ' + tokens[user]);

describe('preference and export authentication', () => {
  it.each([
    ['get', PREFS],
    ['patch', PREFS],
    ['get', EXPORT + '?format=csv'],
    ['get', EXPORT + '?format=json'],
  ])('%s %s requires an authentic user', async (method, path) => {
    await request(app)[method](path).set('x-user-id', B).expect(401);
    await asUser(method, path, 'forged').expect(401);
  });
});

describe('displayCurrency preferences', () => {
  it('returns USD without inserting a row until a preference is saved', async () => {
    const response = await asUser('get', PREFS).expect(200);
    expect(response.body).toEqual({ displayCurrency: 'USD' });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(await UserPreference.countDocuments({})).toBe(0);
  });

  it('persists each account preference independently, including on subsequent GETs', async () => {
    await asUser('patch', PREFS, B).send({ displayCurrency: 'EUR' }).expect(200);
    await asUser('patch', PREFS).query({ userId: B })
      .set('x-user-id', B).send({ displayCurrency: 'INR' }).expect(200);
    const a = await asUser('get', PREFS).query({ userId: B }).expect(200);
    const b = await asUser('get', PREFS, B).expect(200);
    expect(a.body).toEqual({ displayCurrency: 'INR' });
    expect(b.body).toEqual({ displayCurrency: 'EUR' });
    await asUser('patch', PREFS).send({ displayCurrency: 'SGD' }).expect(200);
    expect(await UserPreference.countDocuments({ userId: A })).toBe(1);
    expect((await asUser('get', PREFS)).body).toEqual({ displayCurrency: 'SGD' });
  });

  it.each([
    {}, { displayCurrency: 'XYZ' }, { displayCurrency: 'usd' },
    { displayCurrency: 5 }, { displayCurrency: null },
    { displayCurrency: { $ne: 'USD' } }, { displayCurrency: ['USD'] },
    { displayCurrency: 'USD', userId: B },
  ])('rejects invalid input %j without mutating preferences', async (body) => {
    await UserPreference.create({ userId: A, displayCurrency: 'GBP' });
    await UserPreference.create({ userId: B, displayCurrency: 'JPY' });
    await asUser('patch', PREFS).send(body).expect(400);
    expect((await asUser('get', PREFS)).body.displayCurrency).toBe('GBP');
    expect((await asUser('get', PREFS, B)).body.displayCurrency).toBe('JPY');
  });

  it('concurrent first-time updates produce one owner row', async () => {
    await Promise.all([
      asUser('patch', PREFS).send({ displayCurrency: 'CAD' }).expect(200),
      asUser('patch', PREFS).send({ displayCurrency: 'AUD' }).expect(200),
    ]);
    expect(await UserPreference.countDocuments({ userId: A })).toBe(1);
    expect(['CAD', 'AUD']).toContain((await asUser('get', PREFS)).body.displayCurrency);
  });
});

describe('subscription export', () => {
  it('includes only the signed-in owner’s data and preserves original amounts and currencies', async () => {
    await Subscription.create([
      { ...plan, userId: A, name: 'Own plan' },
      { ...plan, userId: B, name: 'Foreign plan', amount: 90 },
    ]);
    const result = await asUser('get', EXPORT).query({ format: 'json', userId: B }).expect(200);
    expect(result.headers['content-type']).toMatch(/^application\/json/);
    expect(result.headers['content-disposition']).toBe('attachment; filename="subscriptions.json"');
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.body).toEqual([expect.objectContaining({ name: 'Own plan', currency: 'INR', amount: 12.75 })]);
    expect(Object.keys(result.body[0])).not.toContain('userId');
    expect(Object.keys(result.body[0])).not.toContain('sourceCandidateId');
    const other = await asUser('get', EXPORT, B).query({ format: 'json' }).expect(200);
    expect(other.body.map(row => row.name)).toEqual(['Foreign plan']);
  });

  it('quotes separators, embedded quotes and newlines and neutralizes spreadsheet formulas', async () => {
    // Insert legacy/untrusted names directly so the test covers tabs/CR even though the
    // current Mongoose name schema trims these inputs when creating subscriptions.
    const inputs = [
      '=HYPERLINK("https://example.test")', '+SUM(1,2)', '-2+3', '@SUM(3)',
      '\tFormula', '\rFormula', '  =1+2', '＝1+2',
      'A, "B"\nnext line',
    ];
    await Subscription.collection.insertMany(inputs.map((name, i) => ({
      ...plan, name, userId: A, renewalDate: new Date(2030, 2, i + 1),
    })));
    await Subscription.create({ ...plan, userId: B, name: 'Do not export' });
    const { text, headers } = await asUser('get', EXPORT).query({ format: 'csv', userId: B }).expect(200);
    expect(headers['content-type']).toMatch(/^text\/csv/);
    expect(headers['content-disposition']).toBe('attachment; filename="subscriptions.csv"');
    expect(headers['cache-control']).toBe('no-store');
    expect(text).not.toContain('Do not export');
    for (const value of inputs.slice(0, -1)) {
      expect(text).toContain('"' + "'" + value.replace(/"/g, '""') + '"');
    }
    expect(text).toContain('"A, ""B""\nnext line"');
    expect(text.split('\r\n')[0]).toContain('name,amount,currency');
    expect(text).toContain(',12.75,"INR",');
  });

  it('returns an empty JSON list or header-only CSV for an empty account', async () => {
    const json = await asUser('get', EXPORT).query({ format: 'json' }).expect(200);
    expect(json.body).toEqual([]);
    const csv = await asUser('get', EXPORT).query({ format: 'csv' }).expect(200);
    expect(csv.text.split('\r\n')).toEqual([
      'name,amount,currency,billingCycle,category,renewalDate,isTrial,trialEndsAt,source,status,createdAt,updatedAt', '',
    ]);
  });

  it.each(['', '?format=xml', '?format=CSV', '?format=csv&format=json', '?format[x]=json'])(
    'rejects unsupported or ambiguous format (%s)', async suffix => {
      await asUser('get', EXPORT + suffix).expect(400);
    }
  );
});
