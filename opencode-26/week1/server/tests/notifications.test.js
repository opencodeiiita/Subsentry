import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../src/app.js';
import { SUBSCRIPTION_STATUS } from '../src/constants/subscription.constants.js';
import { runRenewalAlertJob } from '../src/jobs/renewalAlertJob.js';
import { AlertRule } from '../src/models/AlertRule.js';
import {
    NOTIFICATION_CHANNELS,
    NOTIFICATION_STATUSES,
    NotificationLog,
} from '../src/models/NotificationLog.js';
import { Subscription } from '../src/models/Subscription.js';
import {
    createConsoleEmailTransport,
    createInAppStore,
    createNotificationDispatcher,
} from '../src/services/notificationDispatcher.js';
import { startDb, stopDb } from './helpers/testDb.js';

const USER_A = 'user_notif_alice';
const USER_B = 'user_notif_bob';
const tokens = {};

beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(publicKey));
    vi.stubEnv('CLERK_SECRET_KEY', undefined);
    vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
    vi.stubEnv('CLERK_CLOCK_SKEW_MS', '5000');

    await startDb();
    await NotificationLog.syncIndexes();

    const nowSec = Math.floor(Date.now() / 1000);
    const signToken = (sub) =>
        new SignJWT({ azp: 'http://localhost:3000' })
            .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
            .setIssuer('https://clerk.example.com')
            .setSubject(sub)
            .setIssuedAt(nowSec - 60)
            .setExpirationTime(nowSec + 600)
            .sign(privateKey);

    tokens[USER_A] = await signToken(USER_A);
    tokens[USER_B] = await signToken(USER_B);
}, 120_000);

afterAll(async () => {
    vi.unstubAllEnvs();
    await stopDb();
});

beforeEach(async () => {
    await Promise.all([
        AlertRule.deleteMany({}),
        Subscription.deleteMany({}),
        NotificationLog.deleteMany({}),
    ]);
});

function daysFrom(base, offsetDays) {
    const d = new Date(base);
    d.setDate(d.getDate() + offsetDays);
    return d;
}

describe('NotificationLog idempotency and renewalAlertJob', () => {
    it('enforces unique compound index per (userId, subscriptionId, renewalDate, channel)', async () => {
        const subId = new mongoose.Types.ObjectId();
        const renewalDate = new Date('2026-12-25T10:00:00.000Z');

        await NotificationLog.create({
            userId: USER_A,
            subscriptionId: subId,
            channel: NOTIFICATION_CHANNELS.EMAIL,
            renewalDate,
            status: NOTIFICATION_STATUSES.SENT,
        });

        await expect(
            NotificationLog.create({
                userId: USER_A,
                subscriptionId: subId,
                channel: NOTIFICATION_CHANNELS.EMAIL,
                renewalDate,
                status: NOTIFICATION_STATUSES.PENDING,
            })
        ).rejects.toMatchObject({ code: 11000 });

        // Different channel for the same renewal cycle is permitted.
        const inAppLog = await NotificationLog.create({
            userId: USER_A,
            subscriptionId: subId,
            channel: NOTIFICATION_CHANNELS.IN_APP,
            renewalDate,
            status: NOTIFICATION_STATUSES.SENT,
        });
        expect(inAppLog.channel).toBe(NOTIFICATION_CHANNELS.IN_APP);
    });

    it('dispatches due alerts once per renewal cycle even across repeated job runs', async () => {
        const now = new Date('2026-12-22T09:00:00.000Z');

        await AlertRule.create({
            userId: USER_A,
            daysBefore: 5,
            channels: ['email', 'in-app'],
            enabled: true,
        });

        const dueSub = await Subscription.create({
            userId: USER_A,
            name: 'Netflix',
            amount: 15.99,
            currency: 'USD',
            billingCycle: 'monthly',
            renewalDate: daysFrom(now, 2),
            status: SUBSCRIPTION_STATUS.ACTIVE,
        });

        // Outside window (10 days away) -> should not trigger.
        await Subscription.create({
            userId: USER_A,
            name: 'Spotify',
            amount: 9.99,
            billingCycle: 'monthly',
            renewalDate: daysFrom(now, 10),
            status: SUBSCRIPTION_STATUS.ACTIVE,
        });

        const emailTransport = createConsoleEmailTransport();
        const inAppStore = createInAppStore();
        const dispatcher = createNotificationDispatcher({ emailTransport, inAppStore });

        const firstRun = await runRenewalAlertJob({ now, dispatcher });
        expect(firstRun.sent).toBe(2);
        expect(firstRun.failed).toBe(0);
        expect(emailTransport.sentMessages).toHaveLength(1);
        expect(inAppStore.items).toHaveLength(1);

        // Second run later the same day must skip already-sent notifications.
        const secondRun = await runRenewalAlertJob({
            now: new Date('2026-12-22T18:00:00.000Z'),
            dispatcher,
        });
        expect(secondRun.sent).toBe(0);
        expect(secondRun.skippedAlreadySent).toBe(2);
        expect(emailTransport.sentMessages).toHaveLength(1);
        expect(inAppStore.items).toHaveLength(1);

        const logs = await NotificationLog.find({ userId: USER_A, subscriptionId: dueSub._id }).lean();
        expect(logs).toHaveLength(2);
        expect(logs.every((l) => l.status === NOTIFICATION_STATUSES.SENT && l.attempts === 1)).toBe(true);
    });

    it('isolates email transport failures per user and retries up to maxAttempts', async () => {
        const now = new Date('2026-12-22T09:00:00.000Z');

        await AlertRule.insertMany([
            { userId: USER_A, daysBefore: 3, channels: ['email', 'in-app'], enabled: true },
            { userId: USER_B, daysBefore: 3, channels: ['email'], enabled: true },
        ]);

        await Subscription.insertMany([
            {
                userId: USER_A,
                name: 'Adobe CC',
                amount: 29.99,
                billingCycle: 'monthly',
                renewalDate: daysFrom(now, 1),
                status: SUBSCRIPTION_STATUS.ACTIVE,
            },
            {
                userId: USER_B,
                name: 'GitHub Pro',
                amount: 4,
                billingCycle: 'monthly',
                renewalDate: daysFrom(now, 1),
                status: SUBSCRIPTION_STATUS.ACTIVE,
            },
        ]);

        let failAliceEmail = true;
        const emailSendCalls = [];
        const flakyEmailTransport = {
            name: 'custom-test',
            async send(payload) {
                emailSendCalls.push(payload.userId);
                if (payload.userId === USER_A && failAliceEmail) {
                    throw new Error('SMTP connection timeout');
                }
                return { provider: 'mock', messageId: 'ok' };
            },
        };
        const dispatcher = createNotificationDispatcher({ emailTransport: flakyEmailTransport });

        // Run 1: Alice email fails, Alice in-app + Bob email succeed without crashing batch.
        const run1 = await runRenewalAlertJob({ now, maxAttempts: 2, dispatcher });
        expect(run1.sent).toBe(2);
        expect(run1.failed).toBe(1);
        expect(run1.errors).toHaveLength(1);
        expect(run1.errors[0]).toMatchObject({
            userId: USER_A,
            channel: NOTIFICATION_CHANNELS.EMAIL,
            message: 'SMTP connection timeout',
        });

        const aliceEmailFailed = await NotificationLog.findOne({
            userId: USER_A,
            channel: NOTIFICATION_CHANNELS.EMAIL,
        }).lean();
        expect(aliceEmailFailed.status).toBe(NOTIFICATION_STATUSES.FAILED);
        expect(aliceEmailFailed.attempts).toBe(1);
        expect(aliceEmailFailed.lastError).toBe('SMTP connection timeout');

        // Run 2 (still failing -> reaches maxAttempts = 2).
        const run2 = await runRenewalAlertJob({ now, maxAttempts: 2, dispatcher });
        expect(run2.failed).toBe(1);
        expect(run2.skippedAlreadySent).toBe(2);

        const aliceAfterCap = await NotificationLog.findOne({
            userId: USER_A,
            channel: NOTIFICATION_CHANNELS.EMAIL,
        }).lean();
        expect(aliceAfterCap.attempts).toBe(2);

        // Run 3 (even if transport recovers, attempts == maxAttempts so it is not retried).
        failAliceEmail = false;
        const callsBeforeCapSkip = emailSendCalls.length;
        const run3 = await runRenewalAlertJob({ now, maxAttempts: 2, dispatcher });
        expect(run3.skippedMaxAttempts).toBe(1);
        expect(emailSendCalls.length).toBe(callsBeforeCapSkip);

        // Verify a retry before hitting cap succeeds and clears lastError.
        await NotificationLog.updateOne(
            { _id: aliceAfterCap._id },
            { $set: { attempts: 1 } }
        );
        const run4 = await runRenewalAlertJob({ now, maxAttempts: 2, dispatcher });
        expect(run4.sent).toBe(1);

        const recovered = await NotificationLog.findById(aliceAfterCap._id).lean();
        expect(recovered.status).toBe(NOTIFICATION_STATUSES.SENT);
        expect(recovered.attempts).toBe(2);
        expect(recovered.lastError).toBeNull();
    });

    it('skips paused, cancelled subscriptions and users with disabled alert rules', async () => {
        const now = new Date('2026-12-22T09:00:00.000Z');

        await AlertRule.insertMany([
            { userId: USER_A, daysBefore: 5, channels: ['email', 'in-app'], enabled: true },
            { userId: USER_B, daysBefore: 5, channels: ['email', 'in-app'], enabled: false },
        ]);

        await Subscription.insertMany([
            {
                userId: USER_A,
                name: 'Paused Plan',
                amount: 12,
                billingCycle: 'monthly',
                renewalDate: daysFrom(now, 1),
                status: SUBSCRIPTION_STATUS.PAUSED,
            },
            {
                userId: USER_A,
                name: 'Cancelled Plan',
                amount: 18,
                billingCycle: 'monthly',
                renewalDate: daysFrom(now, 1),
                status: SUBSCRIPTION_STATUS.CANCELLED,
            },
            {
                userId: USER_B,
                name: 'Disabled Rules Plan',
                amount: 25,
                billingCycle: 'monthly',
                renewalDate: daysFrom(now, 1),
                status: SUBSCRIPTION_STATUS.ACTIVE,
            },
        ]);

        const summary = await runRenewalAlertJob({ now });
        expect(summary.sent).toBe(0);
        expect(summary.failed).toBe(0);
        expect(await NotificationLog.countDocuments({})).toBe(0);
    });
});

describe('In-app notification endpoints (/api/alerts/notifications)', () => {
    it('requires authentication for notifications endpoints', async () => {
        const listRes = await request(app).get('/api/alerts/notifications');
        expect(listRes.status).toBe(401);

        const patchRes = await request(app).patch(
            `/api/alerts/notifications/${new mongoose.Types.ObjectId()}/read`
        );
        expect(patchRes.status).toBe(401);
    });

    it('returns authenticated user in-app feed, supports mark-read, and enforces ownership', async () => {
        const now = new Date('2026-12-22T09:00:00.000Z');

        await AlertRule.insertMany([
            { userId: USER_A, daysBefore: 5, channels: ['email', 'in-app'], enabled: true },
            { userId: USER_B, daysBefore: 5, channels: ['in-app'], enabled: true },
        ]);

        await Subscription.insertMany([
            {
                userId: USER_A,
                name: 'Figma',
                amount: 15,
                billingCycle: 'monthly',
                renewalDate: daysFrom(now, 1),
                status: SUBSCRIPTION_STATUS.ACTIVE,
            },
            {
                userId: USER_A,
                name: 'Notion',
                amount: 10,
                billingCycle: 'monthly',
                renewalDate: daysFrom(now, 2),
                status: SUBSCRIPTION_STATUS.ACTIVE,
            },
            {
                userId: USER_B,
                name: 'Linear',
                amount: 8,
                billingCycle: 'monthly',
                renewalDate: daysFrom(now, 1),
                status: SUBSCRIPTION_STATUS.ACTIVE,
            },
        ]);

        await runRenewalAlertJob({ now });

        // Alice sees only her 2 in-app notifications (not her email log, not Bob's Linear log).
        const feedRes = await request(app)
            .get('/api/alerts/notifications')
            .set('Authorization', `Bearer ${tokens[USER_A]}`);

        expect(feedRes.status).toBe(200);
        expect(feedRes.body.count).toBe(2);
        expect(feedRes.body.unreadCount).toBe(2);
        expect(feedRes.body.notifications.every((n) => n.userId === USER_A && n.channel === 'in-app')).toBe(
            true
        );

        const targetId = feedRes.body.notifications[0]._id;

        // Bob cannot mark Alice's notification as read.
        const crossUserRes = await request(app)
            .patch(`/api/alerts/notifications/${targetId}/read`)
            .set('Authorization', `Bearer ${tokens[USER_B]}`);
        expect(crossUserRes.status).toBe(404);

        // Invalid ID returns 400.
        const invalidIdRes = await request(app)
            .patch('/api/alerts/notifications/not-an-object-id/read')
            .set('Authorization', `Bearer ${tokens[USER_A]}`);
        expect(invalidIdRes.status).toBe(400);

        // Alice marks one notification read.
        const markRes = await request(app)
            .patch(`/api/alerts/notifications/${targetId}/read`)
            .set('Authorization', `Bearer ${tokens[USER_A]}`);
        expect(markRes.status).toBe(200);
        expect(markRes.body.notification.readAt).toBeTruthy();

        const unreadOnlyRes = await request(app)
            .get('/api/alerts/notifications?unreadOnly=true')
            .set('Authorization', `Bearer ${tokens[USER_A]}`);
        expect(unreadOnlyRes.status).toBe(200);
        expect(unreadOnlyRes.body.unreadCount).toBe(1);
        expect(unreadOnlyRes.body.count).toBe(1);
    });
});
