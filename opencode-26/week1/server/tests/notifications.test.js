import { describe, it, expect, beforeEach, vi } from 'vitest';
import mongoose from 'mongoose';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { AlertRule } from '../src/models/AlertRule.js';
import { NotificationLog } from '../src/models/NotificationLog.js';
import { Subscription } from '../src/models/Subscription.js';
import { SUBSCRIPTION_STATUS } from '../src/constants/subscription.constants.js';
import { runRenewalAlertJob } from '../src/jobs/renewalAlertJob.js';
import { normalizeRenewalDate } from '../src/services/notificationDispatcher.js';

const verifyTokenMock = vi.hoisted(() => vi.fn());

vi.mock('@clerk/backend', () => ({
  verifyToken: verifyTokenMock,
}));

const app = createApp();

function daysFromNow(days, base = new Date()) {
  const d = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate()));
  d.setUTCDate(d.getUTCDate() + days);
  return d;
}

describe('Renewal Notification Delivery Engine (#513)', () => {
  let alertRules;
  let subscriptions;
  let logs;

  beforeEach(() => {
    process.env.CLERK_SECRET_KEY = 'sk_test_mock_key';
    alertRules = [];
    subscriptions = [];
    logs = [];

    verifyTokenMock.mockImplementation(async (token) => {
      if (token === 'token-user-a') return { sub: 'user_a' };
      if (token === 'token-user-b') return { sub: 'user_b' };
      throw new Error('Invalid token');
    });

    vi.spyOn(AlertRule, 'find').mockImplementation((query = {}) => ({
      lean: async () =>
        alertRules.filter((r) => (query.enabled === undefined ? true : r.enabled === query.enabled)),
    }));

    vi.spyOn(Subscription, 'find').mockImplementation((query = {}) => ({
      lean: async () =>
        subscriptions.filter((s) => {
          if (query.userId && s.userId !== query.userId) return false;
          if (query.status && s.status !== query.status) return false;
          if (query.renewalDate) {
            const rd = new Date(s.renewalDate).getTime();
            if (query.renewalDate.$gte && rd < new Date(query.renewalDate.$gte).getTime()) return false;
            if (query.renewalDate.$lte && rd > new Date(query.renewalDate.$lte).getTime()) return false;
          }
          return true;
        }),
    }));

    const keyOf = (doc) =>
      `${doc.userId}:${String(doc.subscriptionId)}:${new Date(doc.renewalDate).toISOString()}:${doc.channel}`;

    const wrapLog = (record) => {
      record.save = async function save() {
        const idx = logs.findIndex((item) => String(item._id) === String(record._id));
        if (idx >= 0) logs[idx] = record;
        else logs.push(record);
        return record;
      };
      return record;
    };

    vi.spyOn(NotificationLog, 'findOneAndUpdate').mockImplementation(async (filter, update) => {
      // Handle mark-read controller query
      if (filter._id) {
        const found = logs.find(
          (item) =>
            String(item._id) === String(filter._id) &&
            item.userId === filter.userId &&
            item.channel === filter.channel
        );
        if (!found) return null;
        Object.assign(found, update.$set || {});
        return wrapLog(found);
      }

      // Handle upsert by compound unique key
      const targetKey = keyOf(filter);
      let existing = logs.find((item) => keyOf(item) === targetKey);
      if (existing) return wrapLog(existing);

      const created = wrapLog({
        _id: new mongoose.Types.ObjectId(),
        createdAt: new Date(),
        readAt: null,
        sentAt: null,
        ...(update.$setOnInsert || {}),
      });
      logs.push(created);
      return created;
    });

    vi.spyOn(NotificationLog, 'find').mockImplementation((filter = {}) => {
      const matched = logs
        .filter((item) => {
          if (filter.userId && item.userId !== filter.userId) return false;
          if (filter.channel && item.channel !== filter.channel) return false;
          if (filter.status && item.status !== filter.status) return false;
          if ('readAt' in filter && filter.readAt === null && item.readAt !== null) return false;
          return true;
        })
        .sort((a, b) => new Date(b.sentAt || 0) - new Date(a.sentAt || 0));

      return {
        sort() {
          return this;
        },
        limit(n) {
          return {
            lean: async () => matched.slice(0, n),
          };
        },
      };
    });

    vi.spyOn(NotificationLog, 'countDocuments').mockImplementation(async (filter = {}) =>
      logs.filter((item) => {
        if (filter.userId && item.userId !== filter.userId) return false;
        if (filter.channel && item.channel !== filter.channel) return false;
        if (filter.status && item.status !== filter.status) return false;
        if ('readAt' in filter && filter.readAt === null && item.readAt !== null) return false;
        return true;
      }).length
    );
  });

  it('defines a unique compound index on (userId, subscriptionId, renewalDate, channel)', () => {
    const indexes = NotificationLog.schema.indexes();
    const compound = indexes.find(([fields]) => {
      const keys = Object.keys(fields);
      return (
        keys.length === 4 &&
        fields.userId === 1 &&
        fields.subscriptionId === 1 &&
        fields.renewalDate === 1 &&
        fields.channel === 1
      );
    });

    expect(compound).toBeDefined();
    expect(compound[1]).toMatchObject({ unique: true });
  });

  it('dispatches email and in-app notifications idempotently across repeated job runs', async () => {
    const now = new Date('2026-12-23T10:00:00Z');
    alertRules.push({
      userId: 'user_a',
      daysBefore: 3,
      channels: ['email', 'in-app'],
      enabled: true,
    });
    subscriptions.push({
      _id: new mongoose.Types.ObjectId(),
      userId: 'user_a',
      name: 'Spotify',
      amount: 9.99,
      currency: 'USD',
      billingCycle: 'monthly',
      renewalDate: daysFromNow(2, now),
      status: SUBSCRIPTION_STATUS.ACTIVE,
    });

    const sendMock = vi.fn().mockResolvedValue({ delivered: true });
    const emailTransport = { send: sendMock };

    const firstRun = await runRenewalAlertJob({
      now,
      emailTransport,
      resolveRecipientEmail: async () => 'user-a@example.com',
    });

    expect(firstRun.rulesEvaluated).toBe(1);
    expect(firstRun.subscriptionsMatched).toBe(1);
    expect(firstRun.sent).toBe(2);
    expect(firstRun.failed).toBe(0);
    expect(sendMock).toHaveBeenCalledTimes(1);

    const secondRun = await runRenewalAlertJob({
      now,
      emailTransport,
      resolveRecipientEmail: async () => 'user-a@example.com',
    });

    expect(secondRun.sent).toBe(0);
    expect(secondRun.skipped).toBe(2);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(logs).toHaveLength(2);
    expect(normalizeRenewalDate(logs[0].renewalDate).toISOString()).toBe('2026-12-25T00:00:00.000Z');
  });

  it('logs failed email deliveries without crashing the batch and retries up to maxAttempts', async () => {
    const now = new Date('2026-12-23T10:00:00Z');
    alertRules.push(
      { userId: 'user_fail', daysBefore: 5, channels: ['email'], enabled: true },
      { userId: 'user_ok', daysBefore: 5, channels: ['email'], enabled: true }
    );
    subscriptions.push(
      {
        _id: new mongoose.Types.ObjectId(),
        userId: 'user_fail',
        name: 'Adobe',
        amount: 20,
        billingCycle: 'monthly',
        renewalDate: daysFromNow(1, now),
        status: SUBSCRIPTION_STATUS.ACTIVE,
      },
      {
        _id: new mongoose.Types.ObjectId(),
        userId: 'user_ok',
        name: 'GitHub',
        amount: 4,
        billingCycle: 'monthly',
        renewalDate: daysFromNow(1, now),
        status: SUBSCRIPTION_STATUS.ACTIVE,
      }
    );

    const emailTransport = {
      send: vi.fn(async ({ to }) => {
        if (to === 'fail@example.com') {
          throw new Error('SMTP connection timeout');
        }
        return { delivered: true };
      }),
    };

    const resolveRecipientEmail = async (uid) =>
      uid === 'user_fail' ? 'fail@example.com' : 'ok@example.com';

    const run1 = await runRenewalAlertJob({ now, emailTransport, resolveRecipientEmail, maxAttempts: 2 });
    expect(run1.sent).toBe(1);
    expect(run1.failed).toBe(1);

    const failedLog = logs.find((l) => l.userId === 'user_fail');
    expect(failedLog.status).toBe('FAILED');
    expect(failedLog.attempts).toBe(1);
    expect(failedLog.lastError).toContain('SMTP connection timeout');

    const run2 = await runRenewalAlertJob({ now, emailTransport, resolveRecipientEmail, maxAttempts: 2 });
    expect(run2.failed).toBe(1);
    expect(run2.skipped).toBe(1);

    const run3 = await runRenewalAlertJob({ now, emailTransport, resolveRecipientEmail, maxAttempts: 2 });
    expect(run3.failed).toBe(0);
    expect(run3.skipped).toBe(2);
    expect(failedLog.attempts).toBe(2);
  });

  it('skips disabled rules and cancelled/paused subscriptions', async () => {
    const now = new Date('2026-12-23T10:00:00Z');
    alertRules.push(
      { userId: 'user_a', daysBefore: 7, channels: ['in-app'], enabled: true },
      { userId: 'user_disabled', daysBefore: 7, channels: ['in-app'], enabled: false }
    );
    subscriptions.push(
      {
        _id: new mongoose.Types.ObjectId(),
        userId: 'user_a',
        name: 'Paused Sub',
        amount: 10,
        billingCycle: 'monthly',
        renewalDate: daysFromNow(2, now),
        status: SUBSCRIPTION_STATUS.PAUSED,
      },
      {
        _id: new mongoose.Types.ObjectId(),
        userId: 'user_a',
        name: 'Cancelled Sub',
        amount: 12,
        billingCycle: 'monthly',
        renewalDate: daysFromNow(2, now),
        status: SUBSCRIPTION_STATUS.CANCELLED,
      },
      {
        _id: new mongoose.Types.ObjectId(),
        userId: 'user_disabled',
        name: 'Active Sub Disabled Rule',
        amount: 8,
        billingCycle: 'monthly',
        renewalDate: daysFromNow(2, now),
        status: SUBSCRIPTION_STATUS.ACTIVE,
      }
    );

    const summary = await runRenewalAlertJob({ now });
    expect(summary.sent).toBe(0);
    expect(logs).toHaveLength(0);
  });

  it('exposes user-isolated GET /api/alerts/notifications and PATCH /api/alerts/notifications/:id/read', async () => {
    const now = new Date('2026-12-23T10:00:00Z');
    alertRules.push(
      { userId: 'user_a', daysBefore: 5, channels: ['in-app'], enabled: true },
      { userId: 'user_b', daysBefore: 5, channels: ['in-app'], enabled: true }
    );
    subscriptions.push(
      {
        _id: new mongoose.Types.ObjectId(),
        userId: 'user_a',
        name: 'Notion',
        amount: 8,
        billingCycle: 'monthly',
        renewalDate: daysFromNow(1, now),
        status: SUBSCRIPTION_STATUS.ACTIVE,
      },
      {
        _id: new mongoose.Types.ObjectId(),
        userId: 'user_b',
        name: 'Slack',
        amount: 12,
        billingCycle: 'monthly',
        renewalDate: daysFromNow(1, now),
        status: SUBSCRIPTION_STATUS.ACTIVE,
      }
    );

    await runRenewalAlertJob({ now });

    const listRes = await request(app)
      .get('/api/alerts/notifications')
      .set('Authorization', 'Bearer token-user-a');

    expect(listRes.status).toBe(200);
    expect(listRes.body.count).toBe(1);
    expect(listRes.body.unreadCount).toBe(1);
    expect(listRes.body.notifications[0].userId).toBe('user_a');

    const notifId = String(listRes.body.notifications[0]._id);

    // Cross-user mark-read must fail with 404
    const crossRes = await request(app)
      .patch(`/api/alerts/notifications/${notifId}/read`)
      .set('Authorization', 'Bearer token-user-b');
    expect(crossRes.status).toBe(404);

    // Invalid ObjectId returns 400
    const badIdRes = await request(app)
      .patch('/api/alerts/notifications/not-an-object-id/read')
      .set('Authorization', 'Bearer token-user-a');
    expect(badIdRes.status).toBe(400);

    // Owner marks notification as read
    const readRes = await request(app)
      .patch(`/api/alerts/notifications/${notifId}/read`)
      .set('Authorization', 'Bearer token-user-a');
    expect(readRes.status).toBe(200);
    expect(readRes.body.notification.readAt).toBeTruthy();

    const unreadRes = await request(app)
      .get('/api/alerts/notifications?unreadOnly=true')
      .set('Authorization', 'Bearer token-user-a');
    expect(unreadRes.status).toBe(200);
    expect(unreadRes.body.count).toBe(0);
    expect(unreadRes.body.unreadCount).toBe(0);
  });
});
