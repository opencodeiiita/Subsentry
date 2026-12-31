import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import app from '../src/app.js';
import { Subscription } from '../src/models/Subscription.js';
import { UserPreference } from '../src/models/UserPreference.js';
import { startDb, stopDb } from './helpers/testDb.js';

const ALICE = 'user_preferences_alice';
const BOB = 'user_preferences_bob';
const preferences = '/api/preferences';
const exportsPath = '/api/subscriptions/export';
const tokens = {};
const basePlan = {
  amount: 12.5, currency: 'EUR', billingCycle: 'monthly', category: 'music',
  renewalDate: new Date('2030-02-03T00:00:00Z'), source: 'manual', status: 'active',
};

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const other = await generateKeyPair('RS256');
  vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(publicKey));
  vi.stubEnv('CLERK_SECRET_KEY', undefined);
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  vi.stubEnv('CLERK_ISSUER', 'https://clerk.example.com');
  vi.stubEnv('CLERK_CLOCK_SKEW_MS', '5000');
  const now = Math.floor(Date.now() / 1000);
  const sign = (user, key, expiry) => new SignJWT({ azp: 'http://localhost:3000' })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
    .setIssuer('https://clerk.example.com')
    .setSubject(user)
    .setIssuedAt(now - 120)
    .setExpirationTime(expiry)
    .sign(key);
  tokens[ALICE] = await sign(ALICE, privateKey, now + 600);
  tokens[BOB] = await sign(BOB, privateKey, now + 600);
  tokens.forged = await sign(ALICE, other.privateKey, now + 600);
  tokens.expired = await sign(ALICE, privateKey, now - 60);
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

function authenticated(method, path, user = ALICE) {
  return request(app)[method](path).set('Authorization', 'Bearer ' + tokens[user]);
}

describe.each([
  ['get', preferences],
  ['patch', preferences],
  ['get', exportsPath + '?format=csv'],
  ['get', exportsPath + '?format=json'],
])('authorization on %s %s', (method, path) => {
  it.each(['missing', 'forged', 'expired'])('rejects %s credentials and a spoofed user header', async (kind) => {
    const req = request(app)[method](path).set('x-user-id', BOB);
    if (tokens[kind]) req.set('Authorization', 'Bearer ' + tokens[kind]);
    if (method === 'patch') req.send({ displayCurrency: 'EUR' });
    await req.expect(401);
    expect(await UserPreference.countDocuments()).toBe(0);
  });
});

describe('persisted display currency', () => {
  it('returns USD by default without creating a record', async () => {
    const res = await authenticated('get', preferences).expect(200);
    expect(res.body).toEqual({ displayCurrency: 'USD' });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(await UserPreference.countDocuments()).toBe(0);
  });

  it('persists and updates the choice across independent requests', async () => {
    await authenticated('patch', preferences).send({ displayCurrency: 'INR' }).expect(200);
    const saved = await authenticated('get', preferences).expect(200);
    expect(saved.body).toEqual({ displayCurrency: 'INR' });
    const updated = await authenticated('patch', preferences).send({ displayCurrency: 'JPY' }).expect(200);
    expect(updated.body).toEqual({ displayCurrency: 'JPY' });
    expect(updated.headers['cache-control']).toBe('no-store');
    expect(await UserPreference.countDocuments({ userId: ALICE })).toBe(1);
    expect((await UserPreference.findOne({ userId: ALICE })).displayCurrency).toBe('JPY');
  });

  it('isolates user preferences despite foreign query parameters and rejects foreign body fields', async () => {
    await authenticated('patch', preferences, BOB).send({ displayCurrency: 'GBP' }).expect(200);
    await authenticated('patch', preferences).query({ userId: BOB }).send({ displayCurrency: 'EUR' }).expect(200);
    await authenticated('patch', preferences).send({ userId: BOB, displayCurrency: 'CAD' }).expect(400);
    const mine = await authenticated('get', preferences).query({ userId: BOB }).expect(200);
    const other = await authenticated('get', preferences, BOB).expect(200);
    expect(mine.body).toEqual({ displayCurrency: 'EUR' });
    expect(other.body).toEqual({ displayCurrency: 'GBP' });
  });

  it('supports a currency from the existing static FX table', async () => {
    await authenticated('patch', preferences).send({ displayCurrency: 'CHF' }).expect(200);
    expect((await authenticated('get', preferences).expect(200)).body.displayCurrency).toBe('CHF');
  });

  it.each([
    {}, { displayCurrency: null }, { displayCurrency: 1 }, { displayCurrency: '' },
    { displayCurrency: 'BTC' }, { displayCurrency: 'usd' }, { displayCurrency: ' USD ' },
    { displayCurrency: ['USD'] }, { displayCurrency: { $ne: 'USD' } },
    { displayCurrency: 'constructor' }, { displayCurrency: 'USD', $set: { userId: BOB } },
    [{ displayCurrency: 'USD' }],
  ].map(payload => [payload]))('rejects invalid updates without altering the stored value: %j', async (payload) => {
    await authenticated('patch', preferences).send({ displayCurrency: 'EUR' }).expect(200);
    await authenticated('patch', preferences).send(payload).expect(400);
    expect((await UserPreference.findOne({ userId: ALICE })).displayCurrency).toBe('EUR');
  });

  it('keeps one record for concurrent updates to the same user', async () => {
    const responses = await Promise.all(['USD', 'EUR', 'INR'].map(displayCurrency =>
      authenticated('patch', preferences).send({ displayCurrency })
    ));
    expect(responses.map(res => res.status)).toEqual([200, 200, 200]);
    expect(await UserPreference.countDocuments({ userId: ALICE })).toBe(1);
  });
});

describe('subscription exports', () => {
  it.each(['csv', 'json'])('exports only the authenticated user and sets download headers (%s)', async (format) => {
    await Subscription.create([
      { ...basePlan, userId: ALICE, name: 'My plan' },
      { ...basePlan, userId: BOB, name: 'Foreign secret plan' },
    ]);
    const res = await authenticated('get', exportsPath).query({ format, userId: BOB }).expect(200);
    expect(res.headers['content-disposition']).toBe('attachment; filename="subscriptions.' + format + '"');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).not.toContain('Foreign secret plan');
    expect(res.text).not.toContain(ALICE);
    expect(res.text).not.toContain(BOB);
    expect(res.text).toContain('My plan');
    if (format === 'json') {
      expect(res.headers['content-type']).toMatch(/^application\/json/);
      expect(res.body).toEqual([expect.objectContaining({
        name: 'My plan', amount: 12.5, currency: 'EUR',
        renewalDate: '2030-02-03T00:00:00.000Z',
      })]);
      expect(res.body[0]).not.toHaveProperty('userId');
      expect(res.body[0]).not.toHaveProperty('sourceCandidateId');
    } else {
      expect(res.headers['content-type']).toMatch(/^text\/csv/);
      expect(res.text).toContain('"My plan","12.5","EUR"');
    }
  });

  it.each(['', 'xml', 'CSV', 'csv&format=json'])('rejects unsupported or ambiguous format %s', async format => {
    const query = format.includes('&') ? '?format=' + format : '?format=' + encodeURIComponent(format);
    await authenticated('get', exportsPath + query).expect(400);
  });

  it('rejects missing and object-valued formats', async () => {
    await authenticated('get', exportsPath).expect(400);
    await authenticated('get', exportsPath + '?format%5B%24ne%5D=csv').expect(400);
  });

  it('returns an empty JSON array and header-only CSV for a user with no records', async () => {
    await Subscription.create({ ...basePlan, userId: BOB, name: 'Other' });
    const json = await authenticated('get', exportsPath + '?format=json').expect(200);
    expect(json.body).toEqual([]);
    const csv = await authenticated('get', exportsPath + '?format=csv').expect(200);
    expect(csv.text).toMatch(/^name,amount,currency,/);
    expect(csv.text.trim().split('\r\n')).toHaveLength(1);
  });

  it('neutralizes formula prefixes and safely quotes commas, quotes and multiline values', async () => {
    // Insert directly to also cover legacy/imported cells containing leading whitespace.
    const names = ['=1+1', '+1', '-1', '@A1', '\tformula', '\rformula',
      '  =1+1', '＝1+1', 'normal, "quoted"\nline', 'legitimate'];
    await Subscription.collection.insertMany(names.map(name => ({ ...basePlan, userId: ALICE, name })));
    const csv = await authenticated('get', exportsPath + '?format=csv').expect(200);
    for (const name of names.slice(0, 8)) expect(csv.text).toContain('"' + "'" + name + '",');
    expect(csv.text).toContain('"normal, ""quoted""\nline",');
    expect(csv.text).toContain('"legitimate",');
    const json = await authenticated('get', exportsPath + '?format=json').expect(200);
    expect(json.body.map(row => row.name)).toEqual(names);
  });

  it('does not overwrite or delete any subscription when exporting', async () => {
    const record = await Subscription.create({ ...basePlan, name: 'Backup', userId: ALICE });
    await authenticated('get', exportsPath + '?format=csv').expect(200);
    expect((await Subscription.findById(record._id)).name).toBe('Backup');
  });
});
