import crypto from 'node:crypto';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { Subscription } from '../src/models/Subscription.js';
import { AlertRule } from '../src/models/AlertRule.js';
import { GmailToken } from '../src/models/GmailToken.js';
import { connectTestDb, clearTestDb, disconnectTestDb } from './helpers/testDb.js';

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const { privateKey: wrongPrivateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function createSignedJwt(userId, { expired = false, signingKey = privateKey } = {}) {
    const b64url = (obj) =>
        Buffer.from(JSON.stringify(obj))
            .toString('base64')
            .replace(/=/g, '')
            .replace(/\+/g, '-')
            .replace(/\//g, '_');

    const now = Math.floor(Date.now() / 1000);
    const header = b64url({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' });
    const payload = b64url({
        sub: userId,
        iss: 'https://clerk.example.com',
        azp: 'http://localhost:3000',
        iat: now - 120,
        nbf: now - 120,
        exp: expired ? now - 60 : now + 300,
    });
    const signingInput = `${header}.${payload}`;
    const sig = crypto
        .sign('RSA-SHA256', Buffer.from(signingInput), signingKey)
        .toString('base64')
        .replace(/=/g, '')
        .replace(/\+/g, '-')
        .replace(/\//g, '_');
    return `${signingInput}.${sig}`;
}

describe('Backend authorization & multi-user isolation suite', () => {
    let app;
    let tokenUserA;
    let tokenUserB;

    beforeAll(async () => {
        await connectTestDb();
    }, 300000);

    afterAll(async () => {
        await disconnectTestDb();
    });

    beforeEach(async () => {
        await clearTestDb();
        vi.stubEnv('CLIENT_URL', 'http://localhost:3000');
        vi.stubEnv('CLERK_JWT_KEY', publicKey);
        vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
        vi.stubEnv('CLERK_CLOCK_SKEW_MS', '5000');
        delete process.env.CLERK_SECRET_KEY;

        app = createApp();
        tokenUserA = createSignedJwt('user_a');
        tokenUserB = createSignedJwt('user_b');
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    describe('authentication enforcement across all protected route groups', () => {
        const fakeId = new mongoose.Types.ObjectId().toString();
        const protectedEndpoints = [
            ['get', '/api/subscriptions'],
            ['post', '/api/subscriptions'],
            ['put', `/api/subscriptions/${fakeId}`],
            ['delete', `/api/subscriptions/${fakeId}`],
            ['get', '/api/gmail/auth'],
            ['get', '/api/gmail/status'],
            ['post', '/api/gmail/disconnect'],
            ['get', '/api/gmail/emails'],
            ['post', '/api/gmail/parse'],
            ['post', '/api/gmail/save'],
            ['get', '/api/analytics/overview'],
            ['get', '/api/alerts/rules'],
            ['post', '/api/alerts/rules'],
            ['get', '/api/alerts/upcoming'],
        ];

        it('rejects unauthenticated requests and spoofed x-user-id headers with 401', async () => {
            for (const [method, path] of protectedEndpoints) {
                const unauthRes = await request(app)[method](path);
                expect(unauthRes.status).toBe(401);

                const spoofRes = await request(app)[method](path).set('x-user-id', 'user_a');
                expect(spoofRes.status).toBe(401);
            }
        });

        it('rejects expired, forged, and malformed Bearer tokens with 401', async () => {
            const expiredToken = createSignedJwt('user_a', { expired: true });
            const forgedToken = createSignedJwt('user_a', { signingKey: wrongPrivateKey });

            for (const [method, path] of protectedEndpoints) {
                const expiredRes = await request(app)
                    [method](path)
                    .set('Authorization', `Bearer ${expiredToken}`);
                expect(expiredRes.status).toBe(401);

                const forgedRes = await request(app)
                    [method](path)
                    .set('Authorization', `Bearer ${forgedToken}`);
                expect(forgedRes.status).toBe(401);

                const malformedRes = await request(app)
                    [method](path)
                    .set('Authorization', 'Bearer not.a.jwt');
                expect(malformedRes.status).toBe(401);
            }
        });
    });

    describe('subscriptions isolation & ObjectId validation', () => {
        it('isolates subscription reads, metrics, updates, and deletes per user', async () => {
            const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

            const createA = await request(app)
                .post('/api/subscriptions')
                .set('Authorization', `Bearer ${tokenUserA}`)
                .send({
                    name: 'Netflix',
                    amount: 15,
                    currency: 'USD',
                    billingCycle: 'monthly',
                    category: 'entertainment',
                    renewalDate: tomorrow,
                });
            expect(createA.status).toBe(201);

            const createB = await request(app)
                .post('/api/subscriptions')
                .set('Authorization', `Bearer ${tokenUserB}`)
                .send({
                    name: 'Figma Pro',
                    amount: 45,
                    currency: 'USD',
                    billingCycle: 'monthly',
                    category: 'productivity',
                    renewalDate: tomorrow,
                });
            expect(createB.status).toBe(201);

            const subBId = createB.body.subscription._id;

            // User A only sees User A's subscription and spend
            const listA = await request(app)
                .get('/api/subscriptions')
                .set('Authorization', `Bearer ${tokenUserA}`);
            expect(listA.status).toBe(200);
            expect(listA.body.data).toHaveLength(1);
            expect(listA.body.data[0].name).toBe('Netflix');
            expect(listA.body.meta.monthlySpend).toBe(15);

            // User A cannot update User B's subscription
            const updateAttempt = await request(app)
                .put(`/api/subscriptions/${subBId}`)
                .set('Authorization', `Bearer ${tokenUserA}`)
                .send({ name: 'Hacked', amount: 1 });
            expect(updateAttempt.status).toBe(404);

            // Verify User B's record was NOT mutated
            const subBInDb = await Subscription.findById(subBId);
            expect(subBInDb.name).toBe('Figma Pro');
            expect(subBInDb.amount).toBe(45);

            // User A cannot delete User B's subscription
            const deleteAttempt = await request(app)
                .delete(`/api/subscriptions/${subBId}`)
                .set('Authorization', `Bearer ${tokenUserA}`);
            expect(deleteAttempt.status).toBe(404);

            // Response for non-existent ID matches other-user ID (no existence leak)
            const missingId = new mongoose.Types.ObjectId().toString();
            const missingDelete = await request(app)
                .delete(`/api/subscriptions/${missingId}`)
                .set('Authorization', `Bearer ${tokenUserA}`);
            expect(missingDelete.status).toBe(404);
            expect(missingDelete.body).toEqual(deleteAttempt.body);

            // Verify User B's subscription still exists in DB
            expect(await Subscription.findById(subBId)).not.toBeNull();
        });

        it('returns 400 (never 500) for invalid ObjectId params on PUT and DELETE', async () => {
            const putRes = await request(app)
                .put('/api/subscriptions/not-an-id')
                .set('Authorization', `Bearer ${tokenUserA}`)
                .send({ name: 'Updated' });
            expect(putRes.status).toBe(400);

            const deleteRes = await request(app)
                .delete('/api/subscriptions/not-an-id')
                .set('Authorization', `Bearer ${tokenUserA}`);
            expect(deleteRes.status).toBe(400);
        });
    });

    describe('analytics isolation', () => {
        it('never includes User B subscriptions in User A analytics overview', async () => {
            const nextWeek = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

            await Subscription.create([
                {
                    userId: 'user_a',
                    name: 'Spotify',
                    amount: 10,
                    currency: 'USD',
                    billingCycle: 'monthly',
                    category: 'entertainment',
                    renewalDate: nextWeek,
                    status: 'active',
                },
                {
                    userId: 'user_b',
                    name: 'AWS',
                    amount: 500,
                    currency: 'USD',
                    billingCycle: 'monthly',
                    category: 'other',
                    renewalDate: nextWeek,
                    status: 'active',
                },
            ]);

            const resA = await request(app)
                .get('/api/analytics/overview')
                .set('Authorization', `Bearer ${tokenUserA}`);

            expect(resA.status).toBe(200);
            expect(resA.body.overview.monthlySpend).toBe(10);
            expect(resA.body.overview.yearlySpend).toBe(120);
            expect(resA.body.overview.activeCount).toBe(1);
            expect(resA.body.categories.map((c) => c.category)).toEqual(['entertainment']);
        });
    });

    describe('alerts isolation', () => {
        it('isolates alert rules and upcoming renewal alerts per user', async () => {
            const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);

            await AlertRule.create({
                userId: 'user_b',
                daysBefore: 14,
                channels: ['email'],
                enabled: false,
            });

            await Subscription.create([
                {
                    userId: 'user_a',
                    name: 'GitHub Pro',
                    amount: 4,
                    currency: 'USD',
                    billingCycle: 'monthly',
                    category: 'productivity',
                    renewalDate: tomorrow,
                    status: 'active',
                },
                {
                    userId: 'user_b',
                    name: 'Secret Corp SaaS',
                    amount: 999,
                    currency: 'USD',
                    billingCycle: 'monthly',
                    category: 'productivity',
                    renewalDate: tomorrow,
                    status: 'active',
                },
            ]);

            // User A gets default rules, not User B's disabled/14-day rule
            const rulesA = await request(app)
                .get('/api/alerts/rules')
                .set('Authorization', `Bearer ${tokenUserA}`);
            expect(rulesA.status).toBe(200);
            expect(rulesA.body.isDefault).toBe(true);
            expect(rulesA.body.daysBefore).toBe(3);

            // User A updating rules does not affect User B's rule
            const updateRulesA = await request(app)
                .post('/api/alerts/rules')
                .set('Authorization', `Bearer ${tokenUserA}`)
                .send({ daysBefore: 7, enabled: true });
            expect(updateRulesA.status).toBe(200);

            const ruleBInDb = await AlertRule.findOne({ userId: 'user_b' });
            expect(ruleBInDb.daysBefore).toBe(14);
            expect(ruleBInDb.enabled).toBe(false);

            // User A's upcoming renewals only contain GitHub Pro
            const upcomingA = await request(app)
                .get('/api/alerts/upcoming')
                .set('Authorization', `Bearer ${tokenUserA}`);
            expect(upcomingA.status).toBe(200);
            expect(upcomingA.body.count).toBe(1);
            expect(upcomingA.body.subscriptions[0].name).toBe('GitHub Pro');
        });
    });

    describe('gmail isolation', () => {
        it('prevents User A from reading or disconnecting User B Gmail connection', async () => {
            await GmailToken.create({
                userId: 'user_b',
                email: 'userb@example.com',
                accessToken: 'enc-access',
                refreshToken: 'enc-refresh',
                expiresAt: new Date(Date.now() + 3600 * 1000),
            });

            const statusA = await request(app)
                .get('/api/gmail/status')
                .set('Authorization', `Bearer ${tokenUserA}`);
            expect(statusA.status).toBe(200);
            expect(statusA.body).toEqual({ success: true, connected: false });

            const disconnectA = await request(app)
                .post('/api/gmail/disconnect')
                .set('Authorization', `Bearer ${tokenUserA}`);
            expect(disconnectA.status).toBe(404);

            // User B's token must remain untouched
            const tokenBInDb = await GmailToken.findOne({ userId: 'user_b' });
            expect(tokenBInDb).not.toBeNull();
            expect(tokenBInDb.email).toBe('userb@example.com');
        });
    });
});
