import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../src/app.js';
import { Subscription } from '../src/models/Subscription.js';
import { SubscriptionCandidate } from '../src/models/SubscriptionCandidate.js';
import { AlertRule } from '../src/models/AlertRule.js';
import { GmailToken } from '../src/models/GmailToken.js';
import { startDb, stopDb } from './helpers/testDb.js';
import { decryptToken, encryptToken, refreshAccessToken, searchEmails } from '../src/config/gmail.config.js';

vi.mock('../src/config/gmail.config.js', async (importOriginal) => ({
  ...(await importOriginal()),
  exchangeCodeForTokens: async () => ({ access_token: 'access-a', refresh_token: 'refresh-a' }),
  getUserEmail: async () => 'a@example.test',
  refreshAccessToken: vi.fn(),
  searchEmails: vi.fn(async () => ({ messages: [] })),
}));

const A = 'user_alice';
const B = 'user_bob';
const tokens = {};

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const other = await generateKeyPair('RS256');
  vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(publicKey));
  vi.stubEnv('CLERK_SECRET_KEY', undefined);
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  vi.stubEnv('CLERK_CLOCK_SKEW_MS', '5000');
  vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'ab'.repeat(32));
  vi.stubEnv('TOKEN_ENCRYPTION_KEY_PREVIOUS', undefined);
  await startDb();

  const now = Math.floor(Date.now() / 1000);
  const sign = (user, key, expiry) => new SignJWT({ azp: 'http://localhost:3000' })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
    .setIssuer('https://clerk.example.com')
    .setSubject(user)
    .setIssuedAt(now - 120)
    .setExpirationTime(expiry)
    .sign(key);

  tokens[A] = await sign(A, privateKey, now + 600);
  tokens[B] = await sign(B, privateKey, now + 600);
  tokens.invalid = await sign(A, other.privateKey, now + 600);
  tokens.expired = await sign(A, privateKey, now - 60);
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await stopDb();
});

function asUser(method, path, user = A) {
  return request(app)[method](path).set('Authorization', 'Bearer ' + tokens[user]);
}

// The Google callback uses OAuth state instead of a bearer token.
const item = '/api/subscriptions/' + new mongoose.Types.ObjectId();
const protectedRoutes = [
  ['get', '/api/subscriptions'],
  ['post', '/api/subscriptions'],
  ['put', item],
  ['delete', item],
  ['get', '/api/analytics/overview'],
  ['get', '/api/alerts/rules'],
  ['post', '/api/alerts/rules'],
  ['get', '/api/alerts/upcoming'],
  ['get', '/api/gmail/auth'],
  ['get', '/api/gmail/status'],
  ['post', '/api/gmail/disconnect'],
  ['get', '/api/gmail/emails'],
  ['get', '/api/gmail/sync'],
  ['post', '/api/gmail/sync'],
  ['post', '/api/gmail/parse'],
  ['post', '/api/gmail/save'],
  ['get', '/api/gmail/sync'],
  ['post', '/api/gmail/sync'],
];

describe.each(protectedRoutes)('%s %s', (method, path) => {
  it.each([
    ['missing', 'UNAUTHORIZED'],
    ['malformed', 'INVALID_AUTH_HEADER'],
    ['invalid', 'INVALID_TOKEN'],
    ['expired', 'TOKEN_EXPIRED'],
  ])('rejects %s credentials', async (kind, code) => {
    const req = request(app)[method](path).set('x-user-id', B);
    if (kind === 'malformed') req.set('Authorization', 'Basic example');
    if (tokens[kind]) req.set('Authorization', 'Bearer ' + tokens[kind]);
    const { body } = await req.expect(401);
    // Gmail handlers return their own generic authentication message.
    if (!path.startsWith('/api/gmail/')) expect(body.error.code).toBe(code);
  });
});

describe('signed-in accounts', () => {
  beforeEach(async () => {
    await Promise.all([Subscription, SubscriptionCandidate, AlertRule, GmailToken]
      .map(model => model.deleteMany({})));
  });

  describe('subscriptions', () => {
    const path = '/api/subscriptions';
    const plan = { name: 'Music', amount: 12, billingCycle: 'monthly', renewalDate: '2030-03-01' };
    const rows = () => Subscription.find().sort({ _id: 1 }).lean();

    it('uses the signed-in owner for new subscriptions and list totals', async () => {
      await Subscription.create({ ...plan, userId: B, amount: 90 });
      const created = await asUser('post', path).send({ ...plan, userId: B }).expect(201);
      const id = created.body.subscription._id;
      expect(await Subscription.findById(id).lean()).toMatchObject({ userId: A, amount: 12 });

      const { body } = await asUser('get', path).query({ userId: B }).expect(200);
      expect(body.data).toEqual([expect.objectContaining({ _id: id, userId: A })]);
      expect(body.meta).toMatchObject({ monthlySpend: 12, yearlySpend: 144 });
    });

    it('rejects an invalid creation without writing a record', async () => {
      await asUser('post', path).send({ ...plan, amount: -1 }).expect(400);
      expect(await Subscription.countDocuments()).toBe(0);
    });

    it('lets the owner update and delete one plan without transferring it or affecting another', async () => {
      const other = await Subscription.create({ ...plan, userId: B });
      const mine = await Subscription.create({ ...plan, userId: A });
      const url = `${path}/${mine.id}`;
      await asUser('put', url).send({ amount: 18, userId: B }).expect(200);
      expect(await Subscription.findById(mine.id).lean()).toMatchObject({ amount: 18, userId: A });
      await asUser('delete', url).expect(200);
      expect(await rows()).toEqual([other.toObject()]);
    });

    it('returns 404 for a direct read of a foreign plan (only list reads are supported)', async () => {
      const other = await Subscription.create({ ...plan, userId: B });
      await asUser('get', `${path}/${other.id}`).expect(404);
    });

    for (const method of ['put', 'delete']) {
      function change(id) {
        const req = asUser(method, `${path}/${id}`);
        return method === 'put' ? req.send({ amount: 33 }) : req;
      }

      it(`${method} gives the same response for foreign and missing IDs and leaves both users' plans intact`, async () => {
        await Subscription.create({ ...plan, userId: A });
        const other = await Subscription.create({ ...plan, userId: B });
        const before = await rows();
        const foreign = await change(other.id).expect(404);
        const missing = await change(new mongoose.Types.ObjectId()).expect(404);
        expect(foreign.body).toEqual(missing.body);
        expect(await rows()).toEqual(before);
      });

      it(`${method} rejects a malformed ID without changing any plan`, async () => {
        await Subscription.create({ ...plan, userId: A });
        const before = await rows();
        await change('not-an-id').expect(400);
        expect(await rows()).toEqual(before);
      });
    }
  });


  describe('analytics and alerts', () => {
    async function seedRenewals() {
      const renewalDate = new Date();
      renewalDate.setDate(renewalDate.getDate() + 2);
      // Both records predate the entire six-month trend, even on the last day of a month.
      const common = { billingCycle: 'monthly', renewalDate, createdAt: new Date('2020-01-01') };
      return Subscription.create([
        { ...common, userId: B, name: 'Courses', category: 'education', amount: 95, isTrial: true },
        { ...common, userId: A, name: 'Radio', category: 'music', amount: 12 },
      ]);
    }

    it('scopes totals, category percentages and every month of the trend to the caller', async () => {
      await seedRenewals();
      const { body } = await asUser('get', '/api/analytics/overview').expect(200);
      expect(body.overview).toEqual({ monthlySpend: 12, yearlySpend: 144, activeCount: 1, trialCount: 0 });
      expect(body.categories).toEqual([
        expect.objectContaining({ category: 'music', spend: 12, percentage: 100 }),
      ]);
      expect(body.trendSeries.map(month => month.amount)).toEqual([12, 12, 12, 12, 12, 12]);
    });

    it('uses defaults until the caller saves rules and leaves the other account unchanged', async () => {
      const other = await AlertRule.create({ userId: B, daysBefore: 14, enabled: false });
      const path = '/api/alerts/rules';
      const defaults = await asUser('get', path).expect(200);
      expect(defaults.body).toMatchObject({ isDefault: true, daysBefore: 3, enabled: true });

      const settings = { daysBefore: 5, channels: ['in-app'], enabled: true };
      await asUser('post', path).send({ ...settings, userId: B }).expect(200);
      const saved = await asUser('get', path).expect(200);
      expect(saved.body).toMatchObject({ ...settings, userId: A });
      expect(await AlertRule.findById(other._id).lean()).toEqual(other.toObject());
    });

    it('uses the correct alert window and returns only their renewal when both are due', async () => {
      const [, own] = await seedRenewals();
      await AlertRule.create([{ userId: B, daysBefore: 1 }, { userId: A, daysBefore: 5 }]);
      const { body } = await asUser('get', '/api/alerts/upcoming').expect(200);
      expect(body).toMatchObject({ windowDays: 5, count: 1 });
      expect(body.subscriptions.map(sub => sub._id)).toEqual([own.id]);
    });
  });


  describe('Gmail isolation', () => {
    beforeEach(async () => {
      await GmailToken.create({
        userId: B,
        email: 'b@example.test',
        accessToken: encryptToken('access-b'),
        refreshToken: encryptToken('refresh-b'),
        expiresAt: new Date(Date.now() + 3_600_000),
      });
    });

    it('connects only the user who started the flow and leaves the other mailbox intact', async () => {
      const before = await GmailToken.findOne({ userId: B }).lean();
      const status = () => asUser('get', '/api/gmail/status').query({ userId: B }).expect(200);
      expect((await status()).body.connected).toBe(false);
      await asUser('post', '/api/gmail/disconnect').send({ userId: B }).expect(404);

      const { body } = await asUser('get', '/api/gmail/auth').query({ userId: B }).expect(200);
      const state = new URL(body.authUrl).searchParams.get('state');
      expect(state).toBeTruthy();
      await request(app).get('/api/gmail/callback')
        .query({ code: 'test-code', state })
        .expect(302).expect('Location', /gmail=success/);
      expect((await status()).body).toEqual({
        success: true, connected: true, email: 'a@example.test', connectedAt: expect.any(String),
      });

      await asUser('post', '/api/gmail/disconnect').send({ userId: B }).expect(200);
      expect(await GmailToken.find().lean()).toEqual([before]);
    });

    function connectAlice() {
      return GmailToken.create({
        userId: A,
        email: 'a@example.test',
        accessToken: encryptToken('access-a'),
        refreshToken: encryptToken('refresh-a'),
        expiresAt: new Date(Date.now() + 3_600_000),
      });
    }

    it.each([
      ['get', 'emails'],
      ['post', 'parse'],
      ['post', 'save'],
      ['get', 'sync'],
      ['post', 'sync'],
    ])('uses the signed-in mailbox for %s /gmail/%s', async (method, route) => {
      function scan() {
        const req = asUser(method, '/api/gmail/' + route).query({ userId: B });
        return method === 'post' ? req.send({ userId: B }) : req;
      }

      await scan().expect(400);
      expect(searchEmails).not.toHaveBeenCalled();
      await connectAlice();
      await scan().expect(200);
      expect(searchEmails).toHaveBeenCalledTimes(1);
      expect(searchEmails.mock.calls[0][0]).toBe('access-a');
    });

    it('refreshes an expired connection without changing the other mailbox', async () => {
      const before = await GmailToken.findOne({ userId: B }).lean();
      const mine = await connectAlice();
      mine.expiresAt = new Date(0);
      await mine.save();
      refreshAccessToken.mockResolvedValueOnce({ access_token: 'renewed-a' });

      await asUser('get', '/api/gmail/emails').expect(200);
      expect(refreshAccessToken).toHaveBeenCalledWith(mine.refreshToken);
      expect(searchEmails.mock.calls[0][0]).toBe('renewed-a');
      expect(decryptToken((await GmailToken.findById(mine.id)).accessToken)).toBe('renewed-a');
      expect(await GmailToken.findOne({ userId: B }).lean()).toEqual(before);
    });

    it('rotates only the signed-in mailbox when the encryption key changes', async () => {
      const before = await GmailToken.findOne({ userId: B }).lean();
      await connectAlice();
      vi.stubEnv('TOKEN_ENCRYPTION_KEY_PREVIOUS', 'ab'.repeat(32));
      vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'cd'.repeat(32));
      try {
        await asUser('get', '/api/gmail/emails').expect(200);
        vi.stubEnv('TOKEN_ENCRYPTION_KEY_PREVIOUS', undefined);
        const mine = await GmailToken.findOne({ userId: A });
        expect(decryptToken(mine.accessToken)).toBe('access-a');
        expect(decryptToken(mine.refreshToken)).toBe('refresh-a');
        expect(await GmailToken.findOne({ userId: B }).lean()).toEqual(before);
      } finally {
        vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'ab'.repeat(32));
        vi.stubEnv('TOKEN_ENCRYPTION_KEY_PREVIOUS', undefined);
      }
    });

    it('deduplicates the same message ID separately for each mailbox', async () => {
      const parsedEmails = [{ parsed: true, messageId: 'shared', vendorName: 'Music', confidenceScore: 90 }];
      const save = (user) => asUser('post', '/api/gmail/save', user)
        .send({ userId: B, parsedEmails }).expect(200);
      expect((await save(B)).body.saved).toBe(1);
      expect((await save(A)).body.saved).toBe(1);
      expect((await save(A)).body.skipped).toBe(1);
      const owners = await SubscriptionCandidate.distinct('userId', { messageId: 'shared' });
      expect(owners.sort()).toEqual([A, B].sort());
    });
  });
});
