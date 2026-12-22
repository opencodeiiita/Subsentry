import request from 'supertest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import app from '../src/app.js';
import { AlertRule } from '../src/models/AlertRule.js';
import { Subscription } from '../src/models/Subscription.js';
import { runRenewalAlertJob } from '../src/jobs/renewalAlertJob.js';
import {
    describe,
    it,
    expect,
    vi,
    beforeAll,
    beforeEach,
    afterAll
} from 'vitest';

import mongoose from 'mongoose';
import { NotificationLog } from '../src/models/NotificationLog.js';
import { dispatchNotification } from '../src/services/notificationDispatcher.js';
import { startDb, stopDb } from './helpers/testDb.js';

beforeAll(async () => {
    await startDb();
    await NotificationLog.init();
}, 120000);

beforeEach(async () => {
    await NotificationLog.deleteMany({});
});

afterAll(async () => {
    await stopDb();
});

function makeNotification(channel = 'email') {
    return {
        userId: 'user_test',
        subscriptionId: new mongoose.Types.ObjectId(),
        channel,
        renewalDate: new Date('2030-01-25')
    };
}

describe('NotificationLog model', () => {

    it('sets default values', async () => {
        const log = await NotificationLog.create(
            makeNotification()
        );

        expect(log.status).toBe('PENDING');
        expect(log.attempts).toBe(0);
        expect(log.readAt).toBeNull();
    });

    it('prevents duplicate notifications', async () => {
        const notification = makeNotification();

        await NotificationLog.create(notification);

        await expect(
            NotificationLog.create(notification)
        ).rejects.toMatchObject({ code: 11000 });
    });

    it('allows different notification channels', async () => {
        const notification = makeNotification();

        await NotificationLog.create(notification);

        await NotificationLog.create({
            ...notification,
            channel: 'in-app'
        });

        expect(await NotificationLog.countDocuments()).toBe(2);
    });

    it('allows different renewal dates', async () => {
        const notification = makeNotification();

        await NotificationLog.create(notification);

        await NotificationLog.create({
            ...notification,
            renewalDate: new Date('2030-02-25')
        });

        expect(await NotificationLog.countDocuments()).toBe(2);
    });
});

describe('Notification dispatcher', () => {

    it('stores an in-app notification', async () => {
        const notification = makeNotification('in-app');
        const emailTransport = vi.fn();

        const result = await dispatchNotification(
            notification,
            { emailTransport }
        );

        expect(result.status).toBe('SENT');
        expect(emailTransport).not.toHaveBeenCalled();

        const log = await NotificationLog.findOne(notification);

        expect(log.status).toBe('SENT');
        expect(log.attempts).toBe(1);
    });

    it('does not send duplicate emails', async () => {
        const notification = makeNotification();
        const emailTransport = vi.fn().mockResolvedValue(undefined);

        const first = await dispatchNotification(
            notification, { emailTransport }
        );

        const second = await dispatchNotification(
            notification, { emailTransport }
        );

        expect(first.status).toBe('SENT');
        expect(second.status).toBe('SKIPPED');
        expect(emailTransport).toHaveBeenCalledTimes(1);
        expect(await NotificationLog.countDocuments()).toBe(1);
    });

    it('prevents concurrent duplicate deliveries', async () => {
        const notification = makeNotification();
        const emailTransport = vi.fn().mockResolvedValue(undefined);

        const results = await Promise.all([
            dispatchNotification(notification, { emailTransport }),
            dispatchNotification(notification, { emailTransport })
        ]);

        expect(results.map(r => r.status).sort())
            .toEqual(['SENT', 'SKIPPED']);

        expect(emailTransport).toHaveBeenCalledTimes(1);
    });

    it('retries a failed notification', async () => {
        const notification = makeNotification();

        const emailTransport = vi.fn()
            .mockRejectedValueOnce(new Error('Delivery failed'))
            .mockResolvedValueOnce(undefined);

        const first = await dispatchNotification(
            notification, { emailTransport }
        );

        const second = await dispatchNotification(
            notification, { emailTransport }
        );

        expect(first.status).toBe('FAILED');
        expect(second.status).toBe('SENT');

        const log = await NotificationLog.findOne(notification);

        expect(log.attempts).toBe(2);
        expect(log.lastError).toBeNull();

        expect(emailTransport.mock.calls[0][0].idempotencyKey)
            .toBe(emailTransport.mock.calls[1][0].idempotencyKey);
    });

    it('stops retrying after three attempts', async () => {
        const notification = makeNotification();

        const emailTransport = vi.fn()
            .mockRejectedValue(new Error('Delivery failed'));

        for (let i = 0; i < 3; i++) {
            const result = await dispatchNotification(
                notification, { emailTransport }
            );

            expect(result.status).toBe('FAILED');
        }

        const result = await dispatchNotification(
            notification, { emailTransport }
        );

        expect(result.status).toBe('SKIPPED');
        expect(emailTransport).toHaveBeenCalledTimes(3);

        const log = await NotificationLog.findOne(notification);

        expect(log.attempts).toBe(3);
        expect(log.status).toBe('FAILED');
    });
});

describe('Renewal alert job', () => {
    const now = new Date(2030, 0, 22, 12);

    beforeAll(async () => {
        await AlertRule.init();
        await Subscription.init();
    });

    beforeEach(async () => {
        await AlertRule.deleteMany({});
        await Subscription.deleteMany({});
    });

    async function createRule(userId, options = {}) {
        return AlertRule.create({
            userId,
            daysBefore: 3,
            channels: ['in-app'],
            enabled: true,
            ...options
        });
    }

    async function createSubscription(
        userId, renewalDate, status = 'active'
    ) {
        return Subscription.create({
            userId,
            name: 'Test subscription',
            amount: 100,
            billingCycle: 'monthly',
            renewalDate,
            status
        });
    }

    it('includes only renewals within the alert window', async () => {
        await createRule('user_1');

        const today = await createSubscription(
            'user_1', new Date(2030, 0, 22)
        );

        const boundary = await createSubscription(
            'user_1', new Date(2030, 0, 25, 23, 59, 59, 999)
        );

        await createSubscription(
            'user_1', new Date(2030, 0, 21)
        );

        await createSubscription(
            'user_1', new Date(2030, 0, 26)
        );

        const result = await runRenewalAlertJob({ now });

        expect(result.sent).toBe(2);

        const logs = await NotificationLog.find();

        expect(logs.map(log => log.subscriptionId.toString()))
            .toEqual(expect.arrayContaining([
                today.id,
                boundary.id
            ]));

        expect(logs).toHaveLength(2);
    });

    it('skips paused, cancelled and disabled subscriptions', async () => {
        await createRule('user_1');

        await createRule('user_2', {
            enabled: false
        });

        const date = new Date(2030, 0, 24);

        await createSubscription('user_1', date, 'paused');
        await createSubscription('user_1', date, 'cancelled');
        await createSubscription('user_2', date);
        await createSubscription('user_without_rule', date);

        const result = await runRenewalAlertJob({ now });

        expect(result.sent).toBe(0);
        expect(await NotificationLog.countDocuments()).toBe(0);
    });

    it('prevents duplicate alerts on repeated job runs', async () => {
        await createRule('user_1', {
            channels: ['email', 'in-app']
        });

        await createSubscription(
            'user_1', new Date(2030, 0, 24)
        );

        const emailTransport = vi.fn()
            .mockResolvedValue(undefined);

        const first = await runRenewalAlertJob({
            now, emailTransport
        });

        const second = await runRenewalAlertJob({
            now, emailTransport
        });

        expect(first.sent).toBe(2);
        expect(second.sent).toBe(0);
        expect(second.skipped).toBe(2);

        expect(emailTransport).toHaveBeenCalledTimes(1);
        expect(await NotificationLog.countDocuments()).toBe(2);
    });

    it('isolates email failures and retries them', async () => {
        await createRule('user_failure', {
            channels: ['email', 'in-app']
        });

        await createRule('user_success', {
            channels: ['email']
        });

        const date = new Date(2030, 0, 24);

        await createSubscription('user_failure', date);
        await createSubscription('user_success', date);

        let failedOnce = false;

        const emailTransport = vi.fn(async notification => {
            if (
                notification.userId === 'user_failure' &&
                !failedOnce
            ) {
                failedOnce = true;
                throw new Error('Temporary email failure');
            }
        });

        const first = await runRenewalAlertJob({
            now, emailTransport
        });

        expect(first.failed).toBe(1);
        expect(first.sent).toBe(2);
        expect(first.errors).toBe(0);

        const second = await runRenewalAlertJob({
            now, emailTransport
        });

        expect(second.sent).toBe(1);
        expect(second.skipped).toBe(2);

        const log = await NotificationLog.findOne({
            userId: 'user_failure',
            channel: 'email'
        });

        expect(log.status).toBe('SENT');
        expect(log.attempts).toBe(2);
    });

    it('respects the maximum retry limit', async () => {
        await createRule('user_1', {
            channels: ['email']
        });

        await createSubscription(
            'user_1', new Date(2030, 0, 24)
        );

        const emailTransport = vi.fn()
            .mockRejectedValue(new Error('Delivery failed'));

        for (let i = 0; i < 3; i++) {
            const result = await runRenewalAlertJob({
                now, emailTransport
            });

            expect(result.failed).toBe(1);
        }

        const result = await runRenewalAlertJob({
            now, emailTransport
        });

        expect(result.skipped).toBe(1);
        expect(emailTransport).toHaveBeenCalledTimes(3);

        const log = await NotificationLog.findOne();

        expect(log.status).toBe('FAILED');
        expect(log.attempts).toBe(3);
    });
});

describe('Notification API', () => {
    const userA = 'user_alice';
    const userB = 'user_bob';
    const path = '/api/alerts/notifications';

    const tokens = {};

    beforeAll(async () => {
        const { publicKey, privateKey } =
            await generateKeyPair('RS256');

        const other = await generateKeyPair('RS256');

        vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(publicKey));
        vi.stubEnv('CLERK_SECRET_KEY', undefined);
        vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
        vi.stubEnv('CLERK_CLOCK_SKEW_MS', '5000');

        const now = Math.floor(Date.now() / 1000);

        function sign(userId, key) {
            return new SignJWT({
                azp: 'http://localhost:3000'
            })
                .setProtectedHeader({
                    alg: 'RS256',
                    typ: 'JWT',
                    cat: 'cl_B7d4PD111AAA'
                })
                .setIssuer('https://clerk.example.com')
                .setSubject(userId)
                .setIssuedAt(now - 120)
                .setExpirationTime(now + 600)
                .sign(key);
        }

        tokens[userA] = await sign(userA, privateKey);
        tokens[userB] = await sign(userB, privateKey);
        tokens.invalid = await sign(userA, other.privateKey);
    }, 120000);

    afterAll(() => {
        vi.unstubAllEnvs();
    });

    function asUser(method, url, userId = userA) {
        return request(app)[method](url)
            .set('Authorization', 'Bearer ' + tokens[userId]);
    }

    function createLog(userId, options = {}) {
        return NotificationLog.create({
            ...makeNotification('in-app'),
            userId,
            status: 'SENT',
            ...options
        });
    }

    it('rejects unauthenticated and forged requests', async () => {
        const log = await createLog(userA);
        const readPath = `${path}/${log.id}/read`;

        await request(app).get(path).expect(401);
        await request(app).patch(readPath).expect(401);

        await asUser('get', path, 'invalid').expect(401);

        await asUser('patch', readPath, 'invalid')
            .expect(401);

        const saved = await NotificationLog.findById(log.id);

        expect(saved.readAt).toBeNull();
    });

    it('returns only the users own delivered in-app notifications', async () => {
        const mine = await createLog(userA);

        await createLog(userB);

        await createLog(userA, {
            channel: 'email'
        });

        await createLog(userA, {
            status: 'FAILED'
        });

        await createLog(userA, {
            status: 'PENDING'
        });

        const { body } = await asUser('get', path)
            .query({ userId: userB })
            .expect(200);

        expect(body.count).toBe(1);

        expect(body.notifications[0]._id).toBe(mine.id);
        expect(body.notifications[0].readAt).toBeNull();
    });

    it('returns an empty feed when no notifications exist', async () => {
        const { body } = await asUser('get', path)
            .expect(200);

        expect(body.count).toBe(0);
        expect(body.notifications).toEqual([]);
    });

    it('marks an owned notification as read', async () => {
        const log = await createLog(userA);

        const { body } = await asUser(
            'patch', `${path}/${log.id}/read`
        ).expect(200);

        expect(body.notification.readAt).not.toBeNull();

        const saved = await NotificationLog.findById(log.id);

        expect(saved.readAt.toISOString())
            .toBe(body.notification.readAt);
    });

    it('preserves the original read timestamp', async () => {
        const readAt = new Date('2030-01-20');

        const log = await createLog(userA, {
            readAt
        });

        const { body } = await asUser(
            'patch', `${path}/${log.id}/read`
        ).expect(200);

        expect(body.notification.readAt)
            .toBe(readAt.toISOString());
    });

    it('blocks access to another users notification', async () => {
        const log = await createLog(userB);

        const foreign = await asUser(
            'patch', `${path}/${log.id}/read`
        ).expect(404);

        const missingId = new mongoose.Types.ObjectId();

        const missing = await asUser(
            'patch', `${path}/${missingId}/read`
        ).expect(404);

        expect(foreign.body).toEqual(missing.body);

        const saved = await NotificationLog.findById(log.id);

        expect(saved.readAt).toBeNull();
    });

    it('rejects an invalid notification ID', async () => {
        await asUser(
            'patch', `${path}/invalid-id/read`
        ).expect(400);
    });

    it('does not mark email or undelivered notifications as read', async () => {
        const email = await createLog(userA, {
            channel: 'email'
        });

        const failed = await createLog(userA, {
            status: 'FAILED'
        });

        const pending = await createLog(userA, {
            status: 'PENDING'
        });

        for (const log of [email, failed, pending]) {
            await asUser(
                'patch', `${path}/${log.id}/read`
            ).expect(404);

            const saved = await NotificationLog.findById(log.id);

            expect(saved.readAt).toBeNull();
        }
    });
});
