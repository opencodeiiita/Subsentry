import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import app from '../src/app.js';
import { AlertRule } from '../src/models/AlertRule.js';
import { NotificationLog } from '../src/models/NotificationLog.js';
import { Subscription } from '../src/models/Subscription.js';
import { runRenewalAlertJob } from '../src/jobs/renewalAlertJob.js';
import { startDb, stopDb } from './helpers/testDb.js';

const now = new Date('2028-02-28T16:00:00Z');
const renewalDate = new Date('2028-02-29T00:00:00Z');
const run = emailTransport => runRenewalAlertJob({ now, emailTransport });
const rule = (channels = ['in-app'], userId = 'alice') =>
  AlertRule.create({ userId, channels, daysBefore: 1 });
const plan = (fields = {}) => Subscription.create({
  userId: 'alice', name: 'Music', amount: 8, billingCycle: 'monthly', renewalDate, ...fields,
});
const feed = '/api/alerts/notifications';
let token, jwtKey;
const get = () => request(app).get(feed).auth(token, { type: 'bearer' });
const read = id => request(app).patch(`${feed}/${id}/read`).auth(token, { type: 'bearer' });

beforeAll(async () => {
  await startDb();
  await NotificationLog.init();
}, 120_000);

beforeEach(async () => {
  await Promise.all([AlertRule, Subscription, NotificationLog].map(model => model.deleteMany({})));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(stopDb);

async function createTestSession() {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  jwtKey = await exportSPKI(publicKey);
  token = await new SignJWT({ azp: 'http://localhost:3000' })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
    .setIssuer('https://clerk.example.com').setSubject('alice')
    .setIssuedAt().setExpirationTime('10m').sign(privateKey);
}

describe('renewal delivery', () => {
  it('enforces the unique cycle at the database even outside the job', async () => {
    const key = { userId: 'alice', subscriptionId: (await plan())._id, renewalDate, channel: 'email' };
    expect(await NotificationLog.create(key)).toMatchObject({ status: 'PENDING', attempts: 0, readAt: null });
    await expect(NotificationLog.create(key)).rejects.toMatchObject({ code: 11000 });
  });

  it('includes today and the entire final day across leap day, excluding expired and later plans', async () => {
    await rule();
    for (const date of ['2028-02-27T23:59:59.999Z', '2028-02-28', '2028-02-29T23:59:59.999Z', '2028-03-01']) {
      await plan({ renewalDate: date });
    }
    await run();
    const dates = await NotificationLog.distinct('renewalDate');
    expect(dates.map(d => d.toISOString()).sort()).toEqual(['2028-02-28T00:00:00.000Z', '2028-02-29T23:59:59.999Z']);
  });

  it('ignores disabled or absent rules, paused and cancelled plans and empty channels', async () => {
    await rule();
    await plan({ status: 'paused' });
    await plan({ status: 'cancelled' });
    await AlertRule.create({ userId: 'bob', enabled: false });
    await rule([], 'carol');
    for (const userId of ['bob', 'carol', 'dan']) await plan({ userId });
    expect(await run(vi.fn())).toEqual({ sent: 0, failed: 0, skipped: 0 });
    expect(await NotificationLog.countDocuments()).toBe(0);
  });

  it('sends once per channel under simultaneous and repeated runs, then allows a new cycle', async () => {
    await rule(['in-app', 'email', 'email']);
    const subscription = await plan();
    const send = vi.fn();
    await Promise.all(Array.from({ length: 6 }, () => run(send)));
    await run(send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await NotificationLog.countDocuments({ status: 'SENT', attempts: 1 })).toBe(2);
    subscription.renewalDate = new Date('2028-03-29');
    await subscription.save();
    await runRenewalAlertJob({ now: subscription.renewalDate, emailTransport: send });
    expect(send).toHaveBeenCalledTimes(2);
    expect(await NotificationLog.countDocuments()).toBe(4);
  });

  it('isolates provider failures, retries with the original key and clears errors on success', async () => {
    await rule(['email', 'in-app']);
    await rule(['email'], 'bob');
    await plan();
    await plan({ userId: 'bob' });
    const send = vi.fn(async ({ userId }) => {
      if (userId === 'alice') throw new Error('private credential');
    });
    expect(await run(send)).toMatchObject({ failed: 1, sent: 2 });
    const failed = await NotificationLog.findOne({ status: 'FAILED' });
    expect(failed).toMatchObject({ userId: 'alice', attempts: 1, lastError: 'Email transport failed' });
    send.mockResolvedValue(undefined);
    await Promise.all([run(send), run(send)]);
    expect(send).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ idempotencyKey: failed.id }));
    expect(await NotificationLog.findById(failed.id)).toMatchObject({ status: 'SENT', attempts: 2, lastError: null });
  });

  it('stops after three failed attempts', async () => {
    await rule(['email']);
    await plan();
    const send = vi.fn().mockRejectedValue(new Error());
    for (let i = 0; i < 5; i++) await run(send);
    expect(send).toHaveBeenCalledTimes(3);
    expect(await NotificationLog.findOne()).toMatchObject({ status: 'FAILED', attempts: 3 });
  });

  it.each(['disabled', 'cancelled', 'paused', 'channel removed'])('rechecks eligibility before retry when %s', async change => {
    const settings = await rule(['email']);
    const subscription = await plan();
    const send = vi.fn().mockRejectedValue(new Error());
    await run(send);
    if (change === 'disabled') await settings.updateOne({ enabled: false });
    if (change === 'cancelled' || change === 'paused') await subscription.updateOne({ status: change });
    if (change === 'channel removed') await settings.updateOne({ channels: [] });
    await run(send);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('reclaims interrupted attempts without allowing the old worker to overwrite success', async () => {
    await rule(['email']);
    await plan();
    const retry = vi.fn();
    await run(async () => {
      await NotificationLog.updateOne({}, { claimedAt: new Date(0) });
      await run(retry);
      throw new Error('late failure');
    });
    expect(retry).toHaveBeenCalledTimes(1);
    expect(await NotificationLog.findOne()).toMatchObject({ status: 'SENT', attempts: 2 });
  });

  it('closes an expired final claim without a fourth send', async () => {
    await rule(['email']);
    const subscriptionId = (await plan())._id;
    await NotificationLog.create({ userId: 'alice', subscriptionId, renewalDate, channel: 'email',
      attempts: 3, claimedAt: new Date(0) });
    const send = vi.fn();
    await run(send);
    expect(send).not.toHaveBeenCalled();
    expect(await NotificationLog.findOne()).toMatchObject({ status: 'FAILED', attempts: 3 });
  });
});

describe('email transport', () => {
  beforeEach(async () => {
    await rule(['email']);
    await plan();
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('RESEND_API_KEY', 'test');
    vi.stubEnv('NOTIFICATION_FROM_EMAIL', 'alerts@example.test');
    vi.stubEnv('CLERK_SECRET_KEY', 'test');
    vi.stubGlobal('fetch', vi.fn());
  });

  it('does not silently simulate production delivery without configuration', async () => {
    vi.stubEnv('RESEND_API_KEY', undefined);
    expect(await run()).toMatchObject({ failed: 1 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('allows a development mock without logging recipient or billing details', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('RESEND_API_KEY', undefined);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    expect(await run()).toMatchObject({ sent: 1 });
    expect(info).toHaveBeenCalledWith('[renewals] Mock email accepted');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses an unverified primary address', async () => {
    fetch.mockResolvedValueOnce(Response.json({ primary_email_address_id: 'primary',
      email_addresses: [{ id: 'primary', email_address: 'owner@example.test', verification: { status: 'unverified' } }] }));
    expect(await run()).toMatchObject({ failed: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('uses the verified primary address and preserves payload and key after provider failure', async () => {
    const account = { primary_email_address_id: 'primary', email_addresses: [
      { id: 'other', email_address: 'other@example.test', verification: { status: 'verified' } },
      { id: 'primary', email_address: 'owner@example.test', verification: { status: 'verified' } },
    ] };
    fetch.mockResolvedValueOnce(Response.json(account)).mockResolvedValueOnce(new Response('private', { status: 503 }))
      .mockResolvedValueOnce(Response.json(account)).mockResolvedValueOnce(Response.json({ id: 'ok' }));
    await run();
    expect((await NotificationLog.findOne()).lastError).toBe('Email delivery failed: HTTP 503');
    await Subscription.updateOne({}, { amount: 20 });
    await run();
    const first = fetch.mock.calls[1][1];
    const second = fetch.mock.calls[3][1];
    expect(JSON.parse(first.body).to).toEqual(['owner@example.test']);
    expect(second.body).toBe(first.body);
    expect(second.headers['Idempotency-Key']).toBe((await NotificationLog.findOne()).id);
    expect(second.headers['Idempotency-Key']).toBe(first.headers['Idempotency-Key']);
  });
});

describe('in-app feed', () => {
  beforeAll(createTestSession);
  beforeEach(() => {
    vi.stubEnv('CLERK_JWT_KEY', jwtKey);
    vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  });

  it('requires authentication on both routes', async () => {
    await request(app).get(feed).query({ userId: 'alice' }).expect(401);
    await request(app).patch(feed + '/123/read').send({ userId: 'alice' }).expect(401);
    await request(app).get(feed).set('Authorization', 'Bearer invalid').expect(401);
  });

  it('returns an empty feed for a new user', async () => {
    expect((await get().expect(200)).body).toEqual({ notifications: [], unreadCount: 0, nextCursor: null });
  });

  it('paginates, counts unread items and preserves the first read time', async () => {
    await rule();
    await plan();
    await plan();
    await run();
    const { body } = await get().query({ limit: 1 }).expect(200);
    expect(body.unreadCount).toBe(2);
    expect(body.notifications).toHaveLength(1);
    const [latest] = body.notifications;
    expect(latest.message).toContain('Music');
    expect(latest).not.toHaveProperty('lastError');
    expect(body.nextCursor).toBe(latest._id);
    const next = await get().query({ before: body.nextCursor }).expect(200);
    expect(next.body.notifications[0]._id).not.toBe(latest._id);
    const responses = await Promise.all([read(latest._id).expect(200), read(latest._id).expect(200)]);
    const timestamp = responses[0].body.notification.readAt;
    expect(timestamp).toBeTruthy();
    expect(responses[1].body.notification.readAt).toBe(timestamp);
    const unread = await get().query({ unreadOnly: true }).expect(200);
    expect(unread.body.unreadCount).toBe(1);
    expect(unread.body.notifications).toEqual(next.body.notifications);
  });

  it.each(['foreign', 'email', 'PENDING', 'FAILED'])('hides %s notifications from both routes', async kind => {
    const log = await NotificationLog.create({
      userId: kind === 'foreign' ? 'bob' : 'alice', subscriptionId: (await plan())._id, renewalDate,
      status: ['PENDING', 'FAILED'].includes(kind) ? kind : 'SENT', channel: kind === 'email' ? 'email' : 'in-app',
    });
    const { body } = await get().query({ userId: 'bob' }).expect(200);
    expect(body.notifications).toEqual([]);
    expect(body.unreadCount).toBe(0);
    await read(log.id).send({ userId: 'bob' }).expect(404);
    expect((await NotificationLog.findById(log.id)).readAt).toBeNull();
  });

  it('rejects malformed IDs and invalid filters', async () => {
    await read('invalid').expect(400);
    for (const query of [{ limit: 101 }, { limit: 0 }, { unreadOnly: 'yes' }, { before: 'bad' }]) {
      await get().query(query).expect(400);
    }
  });
});
