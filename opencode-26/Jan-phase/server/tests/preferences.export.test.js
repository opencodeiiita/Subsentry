import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import app from '../src/app.js';
import { escapeCsvCell } from '../src/controllers/subscription.controller.js';
import { Subscription } from '../src/models/Subscription.js';
import { UserPreference } from '../src/models/UserPreference.js';
import { startDb, stopDb } from './helpers/testDb.js';

const USER_A = 'user_pref_alice';
const USER_B = 'user_pref_bob';
const tokens = {};

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const wrongKey = await generateKeyPair('RS256');
  vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(publicKey));
  vi.stubEnv('CLERK_SECRET_KEY', undefined);
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  vi.stubEnv('CLERK_CLOCK_SKEW_MS', '5000');
  await startDb();

  const now = Math.floor(Date.now() / 1000);
  const sign = (user, key, expiry) =>
    new SignJWT({ azp: 'http://localhost:3000' })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
      .setIssuer('https://clerk.example.com')
      .setSubject(user)
      .setIssuedAt(now - 120)
      .setExpirationTime(expiry)
      .sign(key);

  tokens[USER_A] = await sign(USER_A, privateKey, now + 600);
  tokens[USER_B] = await sign(USER_B, privateKey, now + 600);
  tokens.invalid = await sign(USER_A, wrongKey.privateKey, now + 600);
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await stopDb();
});

beforeEach(async () => {
  await Promise.all([
    UserPreference.deleteMany({}),
    Subscription.deleteMany({}),
  ]);
});

describe('Preferences API (/api/preferences)', () => {
  it('rejects unauthenticated GET and PATCH with 401', async () => {
    const getRes = await request(app).get('/api/preferences');
    expect(getRes.status).toBe(401);

    const patchRes = await request(app)
      .patch('/api/preferences')
      .send({ displayCurrency: 'INR' });
    expect(patchRes.status).toBe(401);

    const badTokenRes = await request(app)
      .get('/api/preferences')
      .set('Authorization', `Bearer ${tokens.invalid}`);
    expect(badTokenRes.status).toBe(401);
  });

  it('returns default USD when user has no saved preference', async () => {
    const res = await request(app)
      .get('/api/preferences')
      .set('Authorization', `Bearer ${tokens[USER_A]}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      displayCurrency: 'USD',
      isDefault: true,
    });
  });

  it('normalizes and persists a valid displayCurrency per user', async () => {
    const patchRes = await request(app)
      .patch('/api/preferences')
      .set('Authorization', `Bearer ${tokens[USER_A]}`)
      .send({ displayCurrency: 'inr' });

    expect(patchRes.status).toBe(200);
    expect(patchRes.body.displayCurrency).toBe('INR');
    expect(patchRes.body.isDefault).toBe(false);

    const getA = await request(app)
      .get('/api/preferences')
      .set('Authorization', `Bearer ${tokens[USER_A]}`);
    expect(getA.status).toBe(200);
    expect(getA.body.displayCurrency).toBe('INR');
    expect(getA.body.isDefault).toBe(false);

    // Tenant isolation: User B still gets default USD
    const getB = await request(app)
      .get('/api/preferences')
      .set('Authorization', `Bearer ${tokens[USER_B]}`);
    expect(getB.status).toBe(200);
    expect(getB.body.displayCurrency).toBe('USD');
    expect(getB.body.isDefault).toBe(true);
  });

  it('ignores spoofed userId in request body so users cannot overwrite others', async () => {
    await request(app)
      .patch('/api/preferences')
      .set('Authorization', `Bearer ${tokens[USER_B]}`)
      .send({ displayCurrency: 'EUR' })
      .expect(200);

    const spoofRes = await request(app)
      .patch('/api/preferences')
      .set('Authorization', `Bearer ${tokens[USER_A]}`)
      .send({ userId: USER_B, displayCurrency: 'JPY' });

    expect(spoofRes.status).toBe(200);
    expect(spoofRes.body.displayCurrency).toBe('JPY');

    const prefB = await UserPreference.findOne({ userId: USER_B }).lean();
    expect(prefB.displayCurrency).toBe('EUR');
  });

  it.each([
    { label: 'missing body', body: {} },
    { label: 'empty string', body: { displayCurrency: '' } },
    { label: 'whitespace string', body: { displayCurrency: '   ' } },
    { label: 'number value', body: { displayCurrency: 840 } },
    { label: 'unsupported code ZZZ', body: { displayCurrency: 'ZZZ' } },
    { label: 'unsupported code BTC', body: { displayCurrency: 'BTC' } },
  ])('returns 400 for invalid displayCurrency ($label)', async ({ body }) => {
    const res = await request(app)
      .patch('/api/preferences')
      .set('Authorization', `Bearer ${tokens[USER_A]}`)
      .send(body);

    expect(res.status).toBe(400);
    expect(res.body.error?.code).toBe('INVALID_CURRENCY');
    expect(Array.isArray(res.body.supportedCurrencies)).toBe(true);
  });
});

describe('Subscriptions Export API (GET /api/subscriptions/export)', () => {
  it('rejects unauthenticated requests with 401', async () => {
    const res = await request(app).get('/api/subscriptions/export?format=json');
    expect(res.status).toBe(401);
  });

  it.each(['', 'xml', 'pdf', 'xlsx'])(
    'returns 400 for unsupported export format "%s"',
    async (format) => {
      const url = format
        ? `/api/subscriptions/export?format=${format}`
        : '/api/subscriptions/export';
      const res = await request(app)
        .get(url)
        .set('Authorization', `Bearer ${tokens[USER_A]}`);

      expect(res.status).toBe(400);
      expect(res.body.error?.code).toBe('INVALID_FORMAT');
    }
  );

  it('exports only the authenticated user subscriptions as JSON with proper headers', async () => {
    const renewalDate = new Date('2030-05-10T00:00:00.000Z');
    await Subscription.create([
      {
        userId: USER_A,
        name: 'Alice Stream',
        amount: 15.99,
        currency: 'USD',
        billingCycle: 'monthly',
        category: 'entertainment',
        renewalDate,
      },
      {
        userId: USER_B,
        name: 'Bob Secret',
        amount: 199,
        currency: 'EUR',
        billingCycle: 'yearly',
        category: 'finance',
        renewalDate,
      },
    ]);

    const res = await request(app)
      .get('/api/subscriptions/export?format=json')
      .set('Authorization', `Bearer ${tokens[USER_A]}`);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/i);
    expect(res.headers['content-disposition']).toMatch(
      /attachment;\s*filename="subsentry-subscriptions\.json"/i
    );
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cache-control']).toBe('no-store');

    const payload = JSON.parse(res.text);
    expect(payload.count).toBe(1);
    expect(payload.subscriptions).toHaveLength(1);
    expect(payload.subscriptions[0].name).toBe('Alice Stream');
    expect(res.text).not.toContain('Bob Secret');
  });

  it('exports CSV with proper headers, tenant isolation, and formula injection escaping', async () => {
    const renewalDate = new Date('2030-05-10T00:00:00.000Z');
    await Subscription.create([
      {
        userId: USER_A,
        name: '=cmd|\'/C calc\'!A0',
        amount: 12,
        currency: 'USD',
        billingCycle: 'monthly',
        category: 'productivity',
        renewalDate,
      },
      {
        userId: USER_A,
        name: '+SUM(A1:A2)',
        amount: 5,
        currency: 'USD',
        billingCycle: 'monthly',
        category: 'other',
        renewalDate,
      },
      {
        userId: USER_A,
        name: '-1+1',
        amount: 7,
        currency: 'USD',
        billingCycle: 'monthly',
        category: 'other',
        renewalDate,
      },
      {
        userId: USER_A,
        name: '@attacker, "quoted"',
        amount: 9,
        currency: 'USD',
        billingCycle: 'monthly',
        category: 'other',
        renewalDate,
      },
      {
        userId: USER_B,
        name: 'Bob Private Plan',
        amount: 50,
        currency: 'GBP',
        billingCycle: 'monthly',
        category: 'other',
        renewalDate,
      },
    ]);

    const res = await request(app)
      .get('/api/subscriptions/export?format=csv')
      .set('Authorization', `Bearer ${tokens[USER_A]}`);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/i);
    expect(res.headers['content-disposition']).toMatch(
      /attachment;\s*filename="subsentry-subscriptions\.csv"/i
    );
    expect(res.headers['x-content-type-options']).toBe('nosniff');

    const lines = res.text.split('\r\n');
    expect(lines[0]).toContain('name,amount,currency,billingCycle');
    expect(lines).toHaveLength(5); // header + 4 User A rows
    expect(res.text).not.toContain('Bob Private Plan');

    // Neutralized formula prefixes
    expect(res.text).toContain("'=cmd|'/C calc'!A0");
    expect(res.text).toContain("'+SUM(A1:A2)");
    expect(res.text).toContain("'-1+1");
    expect(res.text).toContain('"\'@attacker, ""quoted"""');
  });

  it('escapes =, +, -, @, \\t, and \\r in escapeCsvCell', () => {
    expect(escapeCsvCell('=1+1')).toBe("'=1+1");
    expect(escapeCsvCell('+1+1')).toBe("'+1+1");
    expect(escapeCsvCell('-1+1')).toBe("'-1+1");
    expect(escapeCsvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(escapeCsvCell('\tfoo')).toBe("'\tfoo");
    expect(escapeCsvCell('\rbar')).toBe('"\'\rbar"');
    expect(escapeCsvCell('Normal Plan')).toBe('Normal Plan');
    expect(escapeCsvCell(null)).toBe('');
    expect(escapeCsvCell(undefined)).toBe('');
  });
});
