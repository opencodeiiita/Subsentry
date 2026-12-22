import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { AlertRule } from '../src/models/AlertRule.js';
import { NotificationLog } from '../src/models/NotificationLog.js';
import { Subscription } from '../src/models/Subscription.js';
import { createEmailTransport } from '../src/services/notificationDispatcher.js';
import { runRenewalAlertJob } from '../src/jobs/renewalAlertJob.js';
import alertsRoutes from '../src/routes/alerts.routes.js';
import { startDb, stopDb } from './helpers/testDb.js';

const now = new Date('2026-12-22T12:00:00Z');
const renewalDate = new Date('2026-12-24T00:00:00Z');
const resolveRecipient = async (userId) => userId + '@example.test';
const app = express();
app.use((req, _res, next) => {
  // Test-only identity injection. The application verifies bearer tokens before these routes.
  if (req.get('x-test-user')) req.user = { id: req.get('x-test-user') };
  next();
});
app.use('/api/alerts', alertsRoutes);

async function seed(userId = 'alice', rule = {}, subscription = {}) {
  await AlertRule.create({ userId, daysBefore: 3, channels: ['in-app', 'email'], enabled: true, ...rule });
  return Subscription.create({
    userId, name: 'Example Plan', amount: 10, billingCycle: 'monthly',
    status: 'active', renewalDate, ...subscription,
  });
}

beforeAll(async () => {
  await startDb();
  await NotificationLog.createIndexes();
}, 120_000);
afterAll(stopDb);
beforeEach(async () => {
  await Promise.all([AlertRule.deleteMany({}), Subscription.deleteMany({}), NotificationLog.deleteMany({})]);
});

describe('renewal delivery', () => {
  it('sends each channel once across repeated and concurrent runs', async () => {
    await seed();
    const emailTransport = vi.fn(async () => {});
    const options = { now, resolveRecipient, emailTransport };
    await Promise.all([runRenewalAlertJob(options), runRenewalAlertJob(options)]);
    await runRenewalAlertJob(options);
    const logs = await NotificationLog.find({}).lean();
    expect(logs).toHaveLength(2);
    expect(logs.every((log) => log.status === 'SENT' && log.attempts === 1)).toBe(true);
    expect(emailTransport).toHaveBeenCalledTimes(1);
    expect(emailTransport.mock.calls[0][0].idempotencyKey).toMatch(/^renewal-[a-f0-9]{24}$/);
  });

  it('isolates failures and retries only up to the attempt cap', async () => {
    await seed('alice');
    await seed('bob');
    const emailTransport = vi.fn(async ({ to }) => {
      if (to.startsWith('alice')) throw new Error('private provider details');
    });
    const options = { now, resolveRecipient, emailTransport, maxAttempts: 2 };
    const first = await runRenewalAlertJob(options);
    expect(first).toMatchObject({ sent: 3, failed: 1, errors: 0 });
    await runRenewalAlertJob(options);
    await runRenewalAlertJob(options);
    const failed = await NotificationLog.findOne({ userId: 'alice', channel: 'email' }).lean();
    expect(failed).toMatchObject({ status: 'FAILED', attempts: 2, lastError: 'Delivery failed.' });
    expect(emailTransport).toHaveBeenCalledTimes(3);
    expect(await NotificationLog.countDocuments({ userId: 'bob', status: 'SENT' })).toBe(2);
  });

  it('retries a failed delivery with the same provider key', async () => {
    await seed('alice', { channels: ['email'] });
    const emailTransport = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce();
    const options = { now, resolveRecipient, emailTransport };
    expect(await runRenewalAlertJob(options)).toMatchObject({ failed: 1 });
    expect(await runRenewalAlertJob(options)).toMatchObject({ sent: 1 });
    expect(emailTransport.mock.calls[0][0].idempotencyKey)
      .toBe(emailTransport.mock.calls[1][0].idempotencyKey);
    expect(await NotificationLog.findOne({})).toMatchObject({ status: 'SENT', attempts: 2 });
  });

  it('skips disabled rules, inactive subscriptions and dates outside the UTC window', async () => {
    await seed('disabled', { enabled: false });
    await seed('paused', {}, { status: 'paused' });
    await seed('cancelled', {}, { status: 'cancelled' });
    await seed('past', {}, { renewalDate: new Date('2026-12-21T23:59:59Z') });
    await seed('later', {}, { renewalDate: new Date('2026-12-26T00:00:00Z') });
    await seed('due', { channels: ['in-app'] }, { renewalDate: new Date('2026-12-25T23:59:59Z') });
    expect(await runRenewalAlertJob({ now })).toMatchObject({ sent: 1, failed: 0 });
    expect(await NotificationLog.find({}).distinct('userId')).toEqual(['due']);
  });

  it('recovers an expired claim without duplicating its record', async () => {
    const sub = await seed('alice', { channels: ['in-app'] });
    await NotificationLog.create({
      userId: 'alice', subscriptionId: sub._id, renewalDate, channel: 'in-app',
      title: 'Reminder', message: 'Renewal', status: 'PENDING', attempts: 1,
      leaseToken: 'old', leaseUntil: new Date(Date.now() - 1000),
    });
    expect(await runRenewalAlertJob({ now })).toMatchObject({ sent: 1 });
    expect(await NotificationLog.findOne({})).toMatchObject({ status: 'SENT', attempts: 2 });
    expect(await NotificationLog.countDocuments({})).toBe(1);
  });

  it('records an unknown outcome when the final claim expires', async () => {
    const sub = await seed('alice', { channels: ['email'] });
    await NotificationLog.create({
      userId: 'alice', subscriptionId: sub._id, renewalDate, channel: 'email',
      title: 'Reminder', message: 'Renewal', status: 'PENDING', attempts: 3,
      leaseToken: 'old', leaseUntil: new Date(Date.now() - 1000),
    });
    const emailTransport = vi.fn();
    expect(await runRenewalAlertJob({ now, resolveRecipient, emailTransport })).toMatchObject({ skipped: 1 });
    expect(await NotificationLog.findOne({})).toMatchObject({
      status: 'FAILED', attempts: 3, lastError: 'Delivery outcome unknown after an expired claim.',
    });
    expect(emailTransport).not.toHaveBeenCalled();
  });

  it('uses a configured provider with a stable idempotency header', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true }));
    const send = createEmailTransport({
      env: { RESEND_API_KEY: 'test-key', NOTIFICATION_FROM_EMAIL: 'alerts@example.test' }, fetchImpl,
    });
    await send({ to: 'alice@example.test', subject: 'Reminder', text: 'Due soon', idempotencyKey: 'key-1' });
    expect(fetchImpl).toHaveBeenCalledWith('https://api.resend.com/emails', expect.objectContaining({
      method: 'POST', headers: expect.objectContaining({ 'Idempotency-Key': 'key-1' }),
    }));
  });

  it('fails closed when production email is unconfigured', async () => {
    const send = createEmailTransport({ env: { NODE_ENV: 'production' } });
    await expect(send({})).rejects.toThrow('not configured');
  });
});

describe('notification feed', () => {
  it('requires auth, scopes reads to the owner, and marks read idempotently', async () => {
    await seed('alice', { channels: ['in-app'] });
    await seed('bob', { channels: ['in-app'] });
    await runRenewalAlertJob({ now });
    await request(app).get('/api/alerts/notifications').expect(401);
    const { body } = await request(app).get('/api/alerts/notifications').set('x-test-user', 'alice').expect(200);
    expect(body.unreadCount).toBe(1);
    expect(body.notifications).toHaveLength(1);
    expect(body.notifications[0]).not.toHaveProperty('leaseToken');
    const id = body.notifications[0].id;
    await request(app).patch('/api/alerts/notifications/' + id + '/read').set('x-test-user', 'bob').expect(404);
    const first = await request(app).patch('/api/alerts/notifications/' + id + '/read').set('x-test-user', 'alice').expect(200);
    const again = await request(app).patch('/api/alerts/notifications/' + id + '/read').set('x-test-user', 'alice').expect(200);
    expect(again.body.notification.readAt).toBe(first.body.notification.readAt);
    const unread = await request(app).get('/api/alerts/notifications?unreadOnly=true').set('x-test-user', 'alice').expect(200);
    expect(unread.body).toMatchObject({ notifications: [], unreadCount: 0 });
  });

  it('rejects invalid filters and IDs', async () => {
    await request(app).get('/api/alerts/notifications?limit=0').set('x-test-user', 'alice').expect(400);
    await request(app).get('/api/alerts/notifications?unreadOnly=yes').set('x-test-user', 'alice').expect(400);
    await request(app).patch('/api/alerts/notifications/not-an-id/read').set('x-test-user', 'alice').expect(400);
  });
});
