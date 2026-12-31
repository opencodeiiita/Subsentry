import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import app from '../src/app.js';
import { Subscription } from '../src/models/Subscription.js';
import { UserPreference } from '../src/models/UserPreference.js';
import { buildSubscriptionsCsv, escapeCsvCell } from '../src/controllers/subscription.controller.js';
import { startDb, stopDb } from './helpers/testDb.js';

const ALICE = 'user_alice';
const BOB = 'user_bob';
const tokens = {};

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const other = await generateKeyPair('RS256');
  vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(publicKey));
  vi.stubEnv('CLERK_SECRET_KEY', undefined);
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  vi.stubEnv('CLERK_CLOCK_SKEW_MS', '5000');
  vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'ab'.repeat(32));
  await startDb();

  const now = Math.floor(Date.now() / 1000);
  const sign = (user, key, exp) =>
    new SignJWT({ azp: 'http://localhost:3000' })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
      .setIssuer('https://clerk.example.com')
      .setSubject(user)
      .setIssuedAt(now - 60)
      .setExpirationTime(exp)
      .sign(key);

  tokens[ALICE] = await sign(ALICE, privateKey, now + 600);
  tokens[BOB] = await sign(BOB, privateKey, now + 600);
  tokens.invalid = await sign(ALICE, other.privateKey, now + 600);
  tokens.expired = await sign(ALICE, privateKey, now - 60);
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await stopDb();
});

beforeEach(async () => {
  await Promise.all([Subscription.deleteMany({}), UserPreference.deleteMany({})]);
});

const asUser = (method, path, user = ALICE) =>
  request(app)[method](path).set('Authorization', `Bearer ${tokens[user]}`);

describe('Authentication and tenant isolation on preferences and export', () => {
  const routes = [
    ['get', '/api/preferences'],
    ['patch', '/api/preferences'],
    ['get', '/api/subscriptions/export'],
  ];

  it.each(routes)('rejects unauthenticated, malformed, invalid, and expired tokens on %s %s', async (method, path) => {
    await request(app)[method](path).set('x-user-id', BOB).expect(401);
    await request(app)[method](path).set('Authorization', 'Basic abc').expect(401);
    await request(app)[method](path).set('Authorization', `Bearer ${tokens.invalid}`).expect(401);
    await request(app)[method](path).set('Authorization', `Bearer ${tokens.expired}`).expect(401);
  });
});

describe('User displayCurrency preferences (/api/preferences)', () => {
  it('defaults to USD when no preference is persisted and saves normalized currency per user', async () => {
    const initial = await asUser('get', '/api/preferences', ALICE).expect(200);
    expect(initial.body).toEqual({ displayCurrency: 'USD', isDefault: true });

    const updated = await asUser('patch', '/api/preferences', ALICE)
      .send({ displayCurrency: ' inr ', userId: BOB })
      .expect(200);
    expect(updated.body).toEqual({ displayCurrency: 'INR', isDefault: false });

    const alicePref = await asUser('get', '/api/preferences', ALICE).expect(200);
    expect(alicePref.body).toEqual({ displayCurrency: 'INR', isDefault: false });

    // Bob's preference remains unaffected despite spoofed userId in Alice's body
    const bobPref = await asUser('get', '/api/preferences', BOB).expect(200);
    expect(bobPref.body).toEqual({ displayCurrency: 'USD', isDefault: true });

    await asUser('patch', '/api/preferences', BOB).send({ displayCurrency: 'eur' }).expect(200);
    expect((await asUser('get', '/api/preferences', ALICE).expect(200)).body.displayCurrency).toBe('INR');
    expect((await asUser('get', '/api/preferences', BOB).expect(200)).body.displayCurrency).toBe('EUR');
  });

  it('falls back safely to USD if a persisted preference is unsupported', async () => {
    await UserPreference.create({ userId: ALICE, displayCurrency: 'ZZZ' });
    const res = await asUser('get', '/api/preferences', ALICE).expect(200);
    expect(res.body.displayCurrency).toBe('USD');
  });

  it.each([
    [null],
    [[]],
    ['INR'],
    [{}],
    [{ displayCurrency: '' }],
    [{ displayCurrency: '   ' }],
    [{ displayCurrency: 123 }],
    [{ displayCurrency: 'US' }],
    [{ displayCurrency: 'USDA' }],
    [{ displayCurrency: 'ZZZ' }],
    [{ displayCurrency: { $ne: 'USD' } }],
  ])('returns 400 for invalid preference payload %j', async (payload) => {
    await asUser('patch', '/api/preferences', ALICE)
      .set('Content-Type', 'application/json')
      .send(payload)
      .expect(400);
    expect(await UserPreference.countDocuments({ userId: ALICE })).toBe(0);
  });
});

describe('Subscriptions export (/api/subscriptions/export)', () => {
  it('exports only the authenticated user subscriptions in JSON with attachment headers', async () => {
    await Subscription.create([
      {
        userId: ALICE,
        name: 'Netflix',
        amount: 15.99,
        currency: 'USD',
        billingCycle: 'monthly',
        category: 'entertainment',
        renewalDate: new Date('2027-02-01T00:00:00.000Z'),
        source: 'manual',
        status: 'active',
      },
      {
        userId: BOB,
        name: 'Bob Secret Plan',
        amount: 99,
        currency: 'EUR',
        billingCycle: 'yearly',
        category: 'finance',
        renewalDate: new Date('2027-03-01T00:00:00.000Z'),
        source: 'gmail',
        status: 'active',
      },
    ]);

    const res = await asUser('get', '/api/subscriptions/export?format=json', ALICE).expect(200);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.headers['content-disposition']).toBe('attachment; filename="subsentry-subscriptions.json"');
    expect(res.headers['cache-control']).toBe('no-store');

    const payload = JSON.parse(res.text);
    expect(payload.count).toBe(1);
    expect(payload.subscriptions).toHaveLength(1);
    expect(payload.subscriptions[0]).toMatchObject({
      name: 'Netflix',
      amount: 15.99,
      currency: 'USD',
      billingCycle: 'monthly',
      category: 'entertainment',
      status: 'active',
    });
    expect(payload.subscriptions[0]).not.toHaveProperty('userId');
    expect(payload.subscriptions[0]).not.toHaveProperty('__v');
    expect(res.text).not.toContain('Bob Secret Plan');
  });

  it('exports CSV with proper headers and neutralizes CSV formula injection payloads', async () => {
    await Subscription.create([
      {
        userId: ALICE,
        name: '=CMD("calc")',
        amount: 10,
        currency: 'USD',
        billingCycle: 'monthly',
        category: 'productivity',
        renewalDate: new Date('2027-02-01T00:00:00.000Z'),
      },
      {
        userId: ALICE,
        name: '+SUM(A1:A2), "Pro"',
        amount: 20,
        currency: 'INR',
        billingCycle: 'yearly',
        category: 'other',
        renewalDate: new Date('2027-02-02T00:00:00.000Z'),
      },
      {
        userId: ALICE,
        name: '-2+3',
        amount: 5,
        currency: 'EUR',
        billingCycle: 'weekly',
        category: 'music',
        renewalDate: new Date('2027-02-03T00:00:00.000Z'),
      },
      {
        userId: ALICE,
        name: '@IMPORTXML("http://evil")',
        amount: 8,
        currency: 'GBP',
        billingCycle: 'custom',
        category: 'education',
        renewalDate: new Date('2027-02-04T00:00:00.000Z'),
      },
      {
        userId: BOB,
        name: 'Foreign Sub',
        amount: 50,
        currency: 'USD',
        billingCycle: 'monthly',
        category: 'other',
        renewalDate: new Date('2027-02-05T00:00:00.000Z'),
      },
    ]);

    const res = await asUser('get', '/api/subscriptions/export?format=csv', ALICE).expect(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toBe('attachment; filename="subsentry-subscriptions.csv"');
    expect(res.headers['cache-control']).toBe('no-store');

    const lines = res.text.split('\r\n');
    expect(lines[0]).toBe(
      'id,name,amount,currency,billingCycle,category,renewalDate,isTrial,trialEndsAt,source,status,createdAt,updatedAt'
    );
    expect(lines).toHaveLength(5);
    expect(res.text).toContain("'=CMD(\"\"calc\"\")");
    expect(res.text).toContain('"\'+SUM(A1:A2), ""Pro"""');
    expect(res.text).toContain("'-2+3");
    expect(res.text).toContain("'@IMPORTXML(\"\"http://evil\"\")");
    expect(res.text).not.toContain('Foreign Sub');
  });

  it('neutralizes leading tab, carriage return, and leading-space formula prefixes in escapeCsvCell', () => {
    expect(escapeCsvCell('\t=1+1')).toBe("'\t=1+1");
    expect(escapeCsvCell('\r=1+1')).toBe('"\'\r=1+1"');
    expect(escapeCsvCell('  =HYPERLINK("http://evil")')).toBe('\'  =HYPERLINK("http://evil")'.replace(/"/g, '""').replace(/^(.+)$/, '"$1"'));
    expect(escapeCsvCell(null)).toBe('');
    expect(escapeCsvCell(undefined)).toBe('');

    const emptyCsv = buildSubscriptionsCsv([]);
    expect(emptyCsv.split('\r\n')).toHaveLength(1);
  });

  it('returns empty collections cleanly when user has no subscriptions', async () => {
    const jsonRes = await asUser('get', '/api/subscriptions/export?format=json', ALICE).expect(200);
    expect(JSON.parse(jsonRes.text)).toMatchObject({ count: 0, subscriptions: [] });

    const csvRes = await asUser('get', '/api/subscriptions/export?format=csv', ALICE).expect(200);
    expect(csvRes.text.split('\r\n')).toHaveLength(1);
  });

  it('rejects unsupported export formats with 400', async () => {
    await asUser('get', '/api/subscriptions/export?format=xml', ALICE).expect(400);
    await asUser('get', '/api/subscriptions/export?format=xlsx', ALICE).expect(400);
    await asUser('get', '/api/subscriptions/export?format=csv&format=json', ALICE).expect(400);
  });
});
