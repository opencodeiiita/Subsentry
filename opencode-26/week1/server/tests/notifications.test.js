import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../src/app.js';
import { AlertRule } from '../src/models/AlertRule.js';
import { Subscription } from '../src/models/Subscription.js';
import {
  NotificationLog,
  NOTIFICATION_CHANNELS,
  NOTIFICATION_STATUS,
} from '../src/models/NotificationLog.js';
import { SUBSCRIPTION_STATUS } from '../src/constants/subscription.constants.js';
import { runRenewalAlertJob } from '../src/jobs/renewalAlertJob.js';
import { createResendTransport } from '../src/services/notificationDispatcher.js';
import { startDb, stopDb } from './helpers/testDb.js';

const ALICE = 'user_alice';
const BOB = 'user_bob';
const tokens = {};

const daysFromDate = (baseDate, offsetDays) => {
  const date = new Date(baseDate);
  date.setHours(9, 0, 0, 0);
  date.setDate(date.getDate() + offsetDays);
  return date;
};

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(publicKey));
  vi.stubEnv('CLERK_SECRET_KEY', undefined);
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  vi.stubEnv('CLERK_CLOCK_SKEW_MS', '5000');
  await startDb();
  await NotificationLog.init();

  const now = Math.floor(Date.now() / 1000);
  const signFor = (sub) =>
    new SignJWT({ azp: 'http://localhost:3000' })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
      .setIssuer('https://clerk.example.com')
      .setSubject(sub)
      .setIssuedAt(now - 120)
      .setExpirationTime(now + 600)
      .sign(privateKey);

  tokens[ALICE] = await signFor(ALICE);
  tokens[BOB] = await signFor(BOB);
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await stopDb();
});

beforeEach(async () => {
  await Promise.all([
    NotificationLog.deleteMany({}),
    AlertRule.deleteMany({}),
    Subscription.deleteMany({}),
  ]);
});

const asUser = (method, path, user = ALICE) =>
  request(app)[method](path).set('Authorization', `Bearer ${tokens[user]}`);

describe('Scheduled Renewal Notification Delivery Engine (#513)', () => {
  it('enforces unique compound index on (userId, subscriptionId, renewalDate, channel)', async () => {
    const renewalDate = daysFromDate(new Date(), 2);
    const sub = await Subscription.create({
      userId: ALICE,
      name: 'Figma Pro',
      amount: 15,
      billingCycle: 'monthly',
      renewalDate,
    });

    await NotificationLog.create({
      userId: ALICE,
      subscriptionId: sub._id,
      channel: NOTIFICATION_CHANNELS.EMAIL,
      renewalDate,
      status: NOTIFICATION_STATUS.SENT,
      attempts: 1,
    });

    await expect(
      NotificationLog.create({
        userId: ALICE,
        subscriptionId: sub._id,
        channel: NOTIFICATION_CHANNELS.EMAIL,
        renewalDate,
        status: NOTIFICATION_STATUS.PENDING,
        attempts: 0,
      })
    ).rejects.toThrow(/duplicate key|E11000/i);
  });

  it('dispatches due alerts across channels and never sends duplicates on repeated runs', async () => {
    const now = new Date('2026-12-21T10:00:00.000Z');
    const dueSub = await Subscription.create({
      userId: ALICE,
      name: 'Netflix',
      amount: 19.99,
      currency: 'USD',
      billingCycle: 'monthly',
      renewalDate: daysFromDate(now, 2),
      status: SUBSCRIPTION_STATUS.ACTIVE,
    });

    await AlertRule.create({
      userId: ALICE,
      daysBefore: 3,
      channels: ['email', 'in-app'],
      enabled: true,
    });

    const sentEmails = [];
    const emailTransport = vi.fn(async (payload) => {
      sentEmails.push(payload);
      return { id: 'msg-1' };
    });

    const firstRun = await runRenewalAlertJob({
      now,
      emailTransport,
      resolveUserEmail: async () => 'alice@example.test',
    });

    expect(firstRun).toMatchObject({
      evaluatedUsers: 1,
      evaluatedSubscriptions: 1,
      sent: 2,
      retried: 0,
      failed: 0,
      skippedDuplicates: 0,
    });
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]).toMatchObject({
      to: 'alice@example.test',
      subscriptionId: dueSub.id,
    });

    const secondRun = await runRenewalAlertJob({
      now: new Date('2026-12-21T18:00:00.000Z'),
      emailTransport,
      resolveUserEmail: async () => 'alice@example.test',
    });

    expect(secondRun).toMatchObject({
      sent: 0,
      failed: 0,
      skippedDuplicates: 2,
    });
    expect(emailTransport).toHaveBeenCalledTimes(1);
    expect(await NotificationLog.countDocuments({ userId: ALICE })).toBe(2);
  });

  it('skips disabled AlertRules as well as cancelled and paused subscriptions', async () => {
    const now = new Date('2026-12-21T10:00:00.000Z');
    const dueDate = daysFromDate(now, 1);

    await Subscription.create([
      {
        userId: ALICE,
        name: 'Paused App',
        amount: 10,
        billingCycle: 'monthly',
        renewalDate: dueDate,
        status: SUBSCRIPTION_STATUS.PAUSED,
      },
      {
        userId: ALICE,
        name: 'Cancelled App',
        amount: 12,
        billingCycle: 'monthly',
        renewalDate: dueDate,
        status: SUBSCRIPTION_STATUS.CANCELLED,
      },
      {
        userId: BOB,
        name: 'Bob Active App',
        amount: 25,
        billingCycle: 'monthly',
        renewalDate: dueDate,
        status: SUBSCRIPTION_STATUS.ACTIVE,
      },
    ]);

    await AlertRule.create([
      { userId: ALICE, daysBefore: 3, channels: ['email', 'in-app'], enabled: true },
      { userId: BOB, daysBefore: 5, channels: ['email', 'in-app'], enabled: false },
    ]);

    const emailTransport = vi.fn(async () => ({ id: 'should-not-send' }));
    const summary = await runRenewalAlertJob({ now, emailTransport });

    expect(summary.sent).toBe(0);
    expect(summary.skippedDisabled).toBe(1);
    expect(emailTransport).not.toHaveBeenCalled();
    expect(await NotificationLog.countDocuments()).toBe(0);
  });

  it('isolates transport failures per user, retries failed deliveries, and caps retries at maxAttempts', async () => {
    const now = new Date('2026-12-21T10:00:00.000Z');
    const dueDate = daysFromDate(now, 1);

    await Subscription.create([
      { userId: ALICE, name: 'Spotify', amount: 9.99, billingCycle: 'monthly', renewalDate: dueDate },
      { userId: BOB, name: 'iCloud', amount: 2.99, billingCycle: 'monthly', renewalDate: dueDate },
    ]);

    await AlertRule.create([
      { userId: ALICE, daysBefore: 3, channels: ['email', 'in-app'], enabled: true },
      { userId: BOB, daysBefore: 3, channels: ['email'], enabled: true },
    ]);

    let failAlice = true;
    const emailTransport = vi.fn(async ({ userId }) => {
      if (userId === ALICE && failAlice) {
        throw new Error('SMTP connection refused');
      }
      return { id: `ok-${userId}` };
    });

    // Run 1: Alice email fails (1st attempt), Bob email & Alice in-app still succeed.
    const run1 = await runRenewalAlertJob({ now, maxAttempts: 2, emailTransport });
    expect(run1).toMatchObject({ sent: 2, failed: 1 });
    expect(run1.errors[0]).toMatchObject({
      userId: ALICE,
      channel: 'email',
      attempt: 1,
      error: 'SMTP connection refused',
    });

    // Run 2: Alice email fails again and hits maxAttempts=2.
    const run2 = await runRenewalAlertJob({ now, maxAttempts: 2, emailTransport });
    expect(run2).toMatchObject({ sent: 0, failed: 1, skippedDuplicates: 2 });

    // Run 3: Transport recovers, but Alice's exhausted log (2/2 attempts) is skipped cleanly.
    failAlice = false;
    const run3 = await runRenewalAlertJob({ now, maxAttempts: 2, emailTransport });
    expect(run3).toMatchObject({ sent: 0, skippedDuplicates: 2, skippedExhausted: 1 });

    // Now test successful retry within cap (maxAttempts = 3).
    const run4 = await runRenewalAlertJob({ now, maxAttempts: 3, emailTransport });
    expect(run4).toMatchObject({ sent: 1, retried: 1, failed: 0 });

    const aliceEmailLog = await NotificationLog.findOne({ userId: ALICE, channel: 'email' }).lean();
    expect(aliceEmailLog).toMatchObject({
      status: NOTIFICATION_STATUS.SENT,
      attempts: 3,
      lastError: null,
    });
  });

  it('exposes authenticated GET /api/alerts/notifications and PATCH /api/alerts/notifications/:id/read with tenant isolation', async () => {
    await request(app).get('/api/alerts/notifications').expect(401);
    await request(app)
      .patch(`/api/alerts/notifications/${new mongoose.Types.ObjectId()}/read`)
      .expect(401);

    const now = new Date('2026-12-21T10:00:00.000Z');
    const dueDate = daysFromDate(now, 1);

    const [aliceSub, bobSub] = await Subscription.create([
      { userId: ALICE, name: 'Notion', amount: 8, billingCycle: 'monthly', renewalDate: dueDate },
      { userId: BOB, name: 'Linear', amount: 16, billingCycle: 'monthly', renewalDate: dueDate },
    ]);

    await AlertRule.create([
      { userId: ALICE, daysBefore: 3, channels: ['in-app', 'email'], enabled: true },
      { userId: BOB, daysBefore: 3, channels: ['in-app'], enabled: true },
    ]);

    await runRenewalAlertJob({ now });

    const aliceFeed = await asUser('get', '/api/alerts/notifications', ALICE).expect(200);
    expect(aliceFeed.body).toMatchObject({ count: 1, unreadCount: 1 });
    expect(aliceFeed.body.notifications[0]).toMatchObject({
      userId: ALICE,
      channel: 'in-app',
      status: 'SENT',
      readAt: null,
      subscriptionId: expect.objectContaining({ _id: aliceSub.id, name: 'Notion' }),
    });

    const aliceNotifId = aliceFeed.body.notifications[0]._id;
    const bobLog = await NotificationLog.findOne({ userId: BOB, channel: 'in-app' }).lean();

    // Malformed ID -> 400; foreign Bob ID or missing ID -> identical 404.
    await asUser('patch', '/api/alerts/notifications/not-a-valid-id/read', ALICE).expect(400);
    const foreignRead = await asUser('patch', `/api/alerts/notifications/${bobLog._id}/read`, ALICE).expect(404);
    const missingRead = await asUser(
      'patch',
      `/api/alerts/notifications/${new mongoose.Types.ObjectId()}/read`,
      ALICE
    ).expect(404);
    expect(foreignRead.body).toEqual(missingRead.body);
    expect(bobSub.userId).toBe(BOB);

    // Mark Alice's notification read and verify idempotency + unreadOnly filter.
    const readRes = await asUser('patch', `/api/alerts/notifications/${aliceNotifId}/read`, ALICE).expect(200);
    const firstReadAt = readRes.body.notification.readAt;
    expect(firstReadAt).toBeTruthy();

    const readAgain = await asUser('patch', `/api/alerts/notifications/${aliceNotifId}/read`, ALICE).expect(200);
    expect(readAgain.body.notification.readAt).toBe(firstReadAt);

    const unreadFeed = await asUser('get', '/api/alerts/notifications?unreadOnly=true', ALICE).expect(200);
    expect(unreadFeed.body).toMatchObject({ count: 0, unreadCount: 0, notifications: [] });

    await asUser('get', '/api/alerts/notifications?limit=0', ALICE).expect(400);
  });

  it('supports Nodemailer-style sendMail transports, Resend HTTP transport, and default rules', async () => {
    const now = new Date('2026-12-21T10:00:00.000Z');
    await Subscription.create({
      userId: ALICE,
      name: 'GitHub Copilot',
      amount: 10,
      billingCycle: 'monthly',
      renewalDate: daysFromDate(now, 2),
      status: SUBSCRIPTION_STATUS.ACTIVE,
    });

    const sendMail = vi.fn(async () => ({ messageId: 'nm-1' }));
    const summary = await runRenewalAlertJob({
      now,
      emailTransport: { sendMail },
      resolveUserEmail: async () => 'alice@example.test',
    });

    expect(summary).toMatchObject({ sent: 1, failed: 0 });
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'alice@example.test',
        subject: expect.stringContaining('GitHub Copilot'),
      })
    );

    const mockFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ id: 'resend-123' }),
    }));
    const resend = createResendTransport({
      apiKey: 're_test_key',
      from: 'alerts@subsentry.app',
      fetchFn: mockFetch,
    });
    const res = await resend({ to: 'alice@example.test', subject: 'Hello', text: 'World' });
    expect(res).toEqual({ id: 'resend-123' });
    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.resend.com/emails',
      expect.objectContaining({ method: 'POST' })
    );
  });
});
