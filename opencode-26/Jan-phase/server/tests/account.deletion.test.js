import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import { AlertRule } from '../src/models/AlertRule.js';
import { GmailToken } from '../src/models/GmailToken.js';
import { IgnoredEmail } from '../src/models/IgnoredEmail.js';
import { NotificationLog } from '../src/models/NotificationLog.js';
import { OAuthState } from '../src/models/OAuthState.js';
import { Subscription } from '../src/models/Subscription.js';
import { SubscriptionCandidate } from '../src/models/SubscriptionCandidate.js';
import { startDb, stopDb } from './helpers/testDb.js';

vi.mock('../src/middleware/attachUser.js', () => ({
  default(req, res, next) {
    if (req.headers.authorization === 'Bearer alice') req.user = { id: 'alice' };
    next();
  },
}));

const models = [Subscription, GmailToken, SubscriptionCandidate, IgnoredEmail, OAuthState, AlertRule, NotificationLog];
const endpoint = '/api/account/data';
const purge = body => request(app).delete(endpoint).set('Authorization', 'Bearer alice').send(body);
const snapshot = filter => Promise.all(models.map(model => model.collection.find(filter).toArray()));

beforeAll(startDb, 120_000);
afterAll(stopDb);

beforeEach(async () => {
  for (const model of models) {
    await model.deleteMany({});
    await model.collection.insertMany([
      { userId: 'alice', state: 'state-a', messageId: 'shared' },
      { userId: 'bob', state: 'state-b', messageId: 'shared' },
    ]);
  }
  await Subscription.collection.insertOne({ userId: 'alice' });
});

describe('DELETE /api/account/data', () => {
  it('requires authentication before accepting confirmation', async () => {
    const before = await snapshot({});
    await request(app).delete(endpoint).send({ confirm: 'DELETE' }).expect(401);
    expect(await snapshot({})).toEqual(before);
  });

  it.each([
    {}, { confirm: 'delete' }, { confirm: 'DELETE ' }, { confirm: true }, { confirm: ['DELETE'] },
  ])('rejects %j without writes', async body => {
    const before = await snapshot({});
    await purge(body).expect(400);
    expect(await snapshot({})).toEqual(before);
  });

  it('allows a safe retry after a database failure', async () => {
    const bob = await snapshot({ userId: 'bob' });
    vi.spyOn(AlertRule, 'deleteMany').mockRejectedValueOnce(new Error('Database unavailable'));
    await purge({ confirm: 'DELETE' }).expect(500);
    expect(await snapshot({ userId: 'bob' })).toEqual(bob);
    await purge({ confirm: 'DELETE' }).expect(200);
    expect(await snapshot({})).toEqual(bob);
  });

  it('purges only the authenticated user and returns zero counts on retry', async () => {
    const bob = await snapshot({ userId: 'bob' });
    const counts = {
      subscriptions: 2, gmailTokens: 1, subscriptionCandidates: 1, ignoredEmails: 1,
      oauthStates: 1, alertRules: 1, notificationLogs: 1,
    };
    const first = await purge({ confirm: 'DELETE', userId: 'bob' }).expect(200);
    expect(first.body.deleted).toEqual(counts);
    expect(await snapshot({})).toEqual(bob);

    const retry = await purge({ confirm: 'DELETE' }).expect(200);
    expect(retry.body.deleted).toEqual(Object.fromEntries(Object.keys(counts).map(key => [key, 0])));
    expect(await snapshot({})).toEqual(bob);
  });
});
