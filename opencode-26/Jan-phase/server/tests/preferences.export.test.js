import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import app from '../src/app.js';
import { UserPreference } from '../src/models/UserPreference.js';
import { Subscription } from '../src/models/Subscription.js';
import {
  escapeCsvCell,
  serializeSubscriptionsToCsv,
} from '../src/controllers/subscription.controller.js';
import { startDb, stopDb } from './helpers/testDb.js';

let jwtKey;
let privateKey;

const signToken = (userId, expiresIn = '10m') =>
  new SignJWT({ azp: 'http://localhost:3000' })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
    .setIssuer('https://clerk.example.com')
    .setSubject(userId)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(privateKey);

beforeAll(async () => {
  await startDb();
  await UserPreference.init();
  const keyPair = await generateKeyPair('RS256');
  privateKey = keyPair.privateKey;
  jwtKey = await exportSPKI(keyPair.publicKey);
}, 120_000);

beforeEach(async () => {
  vi.stubEnv('CLERK_JWT_KEY', jwtKey);
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  vi.stubEnv('CLERK_ISSUER', 'https://clerk.example.com');
  await Promise.all([
    UserPreference.deleteMany({}),
    Subscription.deleteMany({}),
  ]);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(stopDb);

describe('CSV escaping helpers', () => {
  it.each([
    ['=CMD("calc")', `"'=CMD(""calc"")"`],
    ['+1+1', "'+1+1"],
    ['-2+3', "'-2+3"],
    ['@SUM(1+1)', "'@SUM(1+1)"],
    ['\t=1+1', `"'\t=1+1"`],
    ['\r=1+1', `"'\r=1+1"`],
    ['  =1+1', "'  =1+1"],
  ])('neutralizes formula injection for %j', (input, expected) => {
    expect(escapeCsvCell(input)).toBe(expected);
  });

  it('quotes commas, double quotes, and newlines per RFC 4180', () => {
    expect(escapeCsvCell('Netflix, Inc.')).toBe('"Netflix, Inc."');
    expect(escapeCsvCell('Plan "Pro"')).toBe('"Plan ""Pro"""');
    expect(escapeCsvCell('Line1\nLine2')).toBe('"Line1\nLine2"');
    expect(escapeCsvCell(null)).toBe('');
    expect(escapeCsvCell(undefined)).toBe('');
    expect(escapeCsvCell('Spotify')).toBe('Spotify');
  });

  it('serializes subscriptions with CRLF rows and expected headers', () => {
    const csv = serializeSubscriptionsToCsv([
      {
        id: 'abc',
        name: 'Spotify',
        amount: 9.99,
        currency: 'USD',
        billingCycle: 'monthly',
        category: 'music',
        status: 'active',
        renewalDate: '2027-01-15T00:00:00.000Z',
        isTrial: false,
        trialEndsAt: '',
        source: 'manual',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ]);
    const lines = csv.split('\r\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(
      'id,name,amount,currency,billingCycle,category,status,renewalDate,isTrial,trialEndsAt,source,createdAt,updatedAt'
    );
    expect(lines[1]).toContain(',Spotify,9.99,USD,monthly,music,active,');
  });
});

describe('User display currency preferences API', () => {
  it('requires authentication on GET and PATCH /api/preferences', async () => {
    await request(app).get('/api/preferences').expect(401);
    await request(app)
      .patch('/api/preferences')
      .send({ displayCurrency: 'EUR' })
      .expect(401);
    await request(app)
      .get('/api/preferences')
      .auth('invalid.jwt.token', { type: 'bearer' })
      .expect(401);
  });

  it('returns USD default without writing a record until updated', async () => {
    const aliceToken = await signToken('alice');
    const res = await request(app)
      .get('/api/preferences')
      .auth(aliceToken, { type: 'bearer' })
      .expect(200);

    expect(res.body).toEqual({
      displayCurrency: 'USD',
      isDefault: true,
    });
    expect(await UserPreference.countDocuments({ userId: 'alice' })).toBe(0);
  });

  it('normalizes, persists, and updates displayCurrency across requests', async () => {
    const aliceToken = await signToken('alice');

    const patch1 = await request(app)
      .patch('/api/preferences')
      .auth(aliceToken, { type: 'bearer' })
      .send({ displayCurrency: '  inr ' })
      .expect(200);

    expect(patch1.body).toMatchObject({
      displayCurrency: 'INR',
      isDefault: false,
    });

    const getRes = await request(app)
      .get('/api/preferences')
      .auth(aliceToken, { type: 'bearer' })
      .expect(200);

    expect(getRes.body).toMatchObject({
      displayCurrency: 'INR',
      isDefault: false,
    });

    const patch2 = await request(app)
      .patch('/api/preferences')
      .auth(aliceToken, { type: 'bearer' })
      .send({ displayCurrency: 'EUR' })
      .expect(200);

    expect(patch2.body.displayCurrency).toBe('EUR');
    expect(await UserPreference.countDocuments({ userId: 'alice' })).toBe(1);
  });

  it.each([
    [{}],
    [{ displayCurrency: '' }],
    [{ displayCurrency: '   ' }],
    [{ displayCurrency: 'ZZZ' }],
    [{ displayCurrency: 'BTC' }],
    [{ displayCurrency: 123 }],
    [{ displayCurrency: null }],
    [{ displayCurrency: ['INR'] }],
    [[]],
  ])('rejects invalid preference payload %j with 400', async (payload) => {
    const aliceToken = await signToken('alice');
    await request(app)
      .patch('/api/preferences')
      .auth(aliceToken, { type: 'bearer' })
      .send(payload)
      .expect(400);
  });

  it('isolates preferences per user and ignores spoofed userId in body', async () => {
    const aliceToken = await signToken('alice');
    const bobToken = await signToken('bob');

    await request(app)
      .patch('/api/preferences')
      .auth(bobToken, { type: 'bearer' })
      .send({ displayCurrency: 'GBP' })
      .expect(200);

    await request(app)
      .patch('/api/preferences')
      .auth(aliceToken, { type: 'bearer' })
      .send({ displayCurrency: 'EUR', userId: 'bob' })
      .expect(200);

    const bobRes = await request(app)
      .get('/api/preferences')
      .auth(bobToken, { type: 'bearer' })
      .expect(200);
    const aliceRes = await request(app)
      .get('/api/preferences')
      .auth(aliceToken, { type: 'bearer' })
      .expect(200);

    expect(bobRes.body.displayCurrency).toBe('GBP');
    expect(aliceRes.body.displayCurrency).toBe('EUR');
  });
});

describe('GET /api/subscriptions/export', () => {
  it('requires authentication for CSV and JSON exports', async () => {
    await request(app).get('/api/subscriptions/export?format=csv').expect(401);
    await request(app).get('/api/subscriptions/export?format=json').expect(401);
  });

  it.each(['xml', 'pdf', ''])('returns 400 for unsupported format %j', async (badFormat) => {
    const aliceToken = await signToken('alice');
    await request(app)
      .get(`/api/subscriptions/export?format=${encodeURIComponent(badFormat)}`)
      .auth(aliceToken, { type: 'bearer' })
      .expect(400);
  });

  it('returns 400 for array or object query injection on format', async () => {
    const aliceToken = await signToken('alice');
    await request(app)
      .get('/api/subscriptions/export?format=csv&format=json')
      .auth(aliceToken, { type: 'bearer' })
      .expect(400);
    await request(app)
      .get('/api/subscriptions/export?format[$ne]=csv')
      .auth(aliceToken, { type: 'bearer' })
      .expect(400);
  });

  it('exports only the authenticated user subscriptions as JSON with download headers', async () => {
    const aliceToken = await signToken('alice');

    await Subscription.create([
      {
        userId: 'alice',
        name: 'Netflix',
        amount: 15.99,
        currency: 'USD',
        billingCycle: 'monthly',
        category: 'entertainment',
        renewalDate: new Date('2027-01-10T00:00:00.000Z'),
      },
      {
        userId: 'bob',
        name: 'Bob Secret Plan',
        amount: 99,
        currency: 'USD',
        billingCycle: 'yearly',
        category: 'finance',
        renewalDate: new Date('2027-02-01T00:00:00.000Z'),
      },
    ]);

    const res = await request(app)
      .get('/api/subscriptions/export?format=json')
      .auth(aliceToken, { type: 'bearer' })
      .expect(200);

    expect(res.headers['content-type']).toMatch(/application\/json/i);
    expect(res.headers['content-disposition']).toMatch(
      /^attachment; filename="subsentry-subscriptions-\d{4}-\d{2}-\d{2}\.json"$/
    );
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');

    const payload = JSON.parse(res.text);
    expect(payload.count).toBe(1);
    expect(payload.subscriptions[0].name).toBe('Netflix');
    expect(res.text).not.toContain('Bob Secret Plan');
  });

  it('defaults omitted format to JSON and supports empty exports cleanly', async () => {
    const aliceToken = await signToken('alice');

    const jsonRes = await request(app)
      .get('/api/subscriptions/export')
      .auth(aliceToken, { type: 'bearer' })
      .expect(200);
    expect(JSON.parse(jsonRes.text)).toMatchObject({ count: 0, subscriptions: [] });

    const csvRes = await request(app)
      .get('/api/subscriptions/export?format=CSV')
      .auth(aliceToken, { type: 'bearer' })
      .expect(200);
    expect(csvRes.text.split('\r\n')).toHaveLength(1);
    expect(csvRes.text).toContain('id,name,amount,currency');
  });

  it('exports scoped CSV with formula-injection neutralization and exposed CORS header', async () => {
    const aliceToken = await signToken('alice');

    await Subscription.create([
      {
        userId: 'alice',
        name: `=CMD|'/C calc'!A0`,
        amount: 10,
        currency: 'USD',
        billingCycle: 'monthly',
        renewalDate: new Date('2027-01-05T00:00:00.000Z'),
      },
      {
        userId: 'alice',
        name: '+SUM(1,2)',
        amount: 5,
        currency: 'USD',
        billingCycle: 'monthly',
        renewalDate: new Date('2027-01-06T00:00:00.000Z'),
      },
      {
        userId: 'alice',
        name: '-2+3',
        amount: 7,
        currency: 'USD',
        billingCycle: 'monthly',
        renewalDate: new Date('2027-01-07T00:00:00.000Z'),
      },
      {
        userId: 'alice',
        name: '@HYPERLINK("http://evil")',
        amount: 12,
        currency: 'USD',
        billingCycle: 'monthly',
        renewalDate: new Date('2027-01-08T00:00:00.000Z'),
      },
      {
        userId: 'bob',
        name: 'Bob Private Tool',
        amount: 50,
        currency: 'EUR',
        billingCycle: 'monthly',
        renewalDate: new Date('2027-01-09T00:00:00.000Z'),
      },
    ]);

    const res = await request(app)
      .get('/api/subscriptions/export?format=csv')
      .auth(aliceToken, { type: 'bearer' })
      .expect(200);

    expect(res.headers['content-type']).toMatch(/text\/csv/i);
    expect(res.headers['content-disposition']).toMatch(
      /^attachment; filename="subsentry-subscriptions-\d{4}-\d{2}-\d{2}\.csv"$/
    );
    expect(res.headers['access-control-expose-headers']).toMatch(/Content-Disposition/i);
    expect(res.text).not.toContain('Bob Private Tool');

    const lines = res.text.split('\r\n');
    expect(lines).toHaveLength(5);
    expect(lines[1]).toContain(`,'=CMD|'/C calc'!A0,`);
    expect(lines[2]).toContain(`,"'+SUM(1,2)",`);
    expect(lines[3]).toContain(`,'-2+3,`);
    expect(lines[4]).toContain(`,"'@HYPERLINK(""http://evil"")",`);
  });
});
