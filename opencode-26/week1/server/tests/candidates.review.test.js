import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../src/app.js';
import { Subscription } from '../src/models/Subscription.js';
import { SubscriptionCandidate } from '../src/models/SubscriptionCandidate.js';
import { saveCandidates } from '../src/services/subscriptionSaver.js';
import { startDb, stopDb } from './helpers/testDb.js';

const USER_A = 'user_cand_alice';
const USER_B = 'user_cand_bob';
const tokens = {};

beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(publicKey));
    vi.stubEnv('CLERK_SECRET_KEY', undefined);
    vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
    vi.stubEnv('CLERK_CLOCK_SKEW_MS', '5000');

    await startDb();
    await SubscriptionCandidate.syncIndexes();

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
        SubscriptionCandidate.deleteMany({}),
        Subscription.deleteMany({}),
    ]);
});

function parsedSample(overrides = {}) {
    return {
        messageId: 'msg-1',
        parsed: true,
        vendorName: 'Netflix',
        rawVendor: 'Netflix Billing <info@netflix.com>',
        vendorIcon: 'netflix',
        confidenceScore: 88,
        signals: ['Matched vendor: Netflix', "Found 'receipt' in subject"],
        extractedData: {
            amount: 15.99,
            currency: 'USD',
            billingCycle: 'monthly',
            renewalDate: new Date('2026-12-28T00:00:00.000Z'),
            transactionType: ['receipt'],
        },
        originalSubject: 'Your Netflix receipt',
        originalSender: 'info@netflix.com',
        emailTimestamp: new Date('2026-12-01T10:00:00.000Z'),
        ...overrides,
    };
}

describe('Candidate Review Workflow API', () => {
    it('requires authentication for all candidate endpoints', async () => {
        const listRes = await request(app).get('/api/gmail/candidates');
        expect(listRes.status).toBe(401);

        const id = new mongoose.Types.ObjectId();
        expect((await request(app).post(`/api/gmail/candidates/${id}/approve`)).status).toBe(401);
        expect((await request(app).post(`/api/gmail/candidates/${id}/reject`)).status).toBe(401);
        expect(
            (await request(app).post('/api/gmail/candidates/batch-approve').send({ candidateIds: [id] })).status
        ).toBe(401);
    });

    it('filters saved candidates by selected messageIds and never creates active subscriptions prematurely', async () => {
        const saveRes = await request(app)
            .post('/api/gmail/save')
            .set('Authorization', `Bearer ${tokens[USER_A]}`)
            .send({
                messageIds: ['msg-selected'],
                parsedEmails: [
                    parsedSample({ messageId: 'msg-selected', vendorName: 'Netflix' }),
                    parsedSample({ messageId: 'msg-unselected', vendorName: 'Spotify' }),
                ],
            });

        expect(saveRes.status).toBe(200);
        expect(saveRes.body.saved).toBe(1);
        expect(await Subscription.countDocuments({ userId: USER_A })).toBe(0);

        const listRes = await request(app)
            .get('/api/gmail/candidates?status=PENDING')
            .set('Authorization', `Bearer ${tokens[USER_A]}`);

        expect(listRes.status).toBe(200);
        expect(listRes.body.count).toBe(1);
        expect(listRes.body.candidates[0]).toMatchObject({
            vendorName: 'Netflix',
            confidenceScore: 88,
            status: 'PENDING',
            signals: ['Matched vendor: Netflix', "Found 'receipt' in subject"],
            metadata: {
                originalSubject: 'Your Netflix receipt',
                originalSender: 'info@netflix.com',
            },
        });
        expect(listRes.body.candidates[0].body).toBeUndefined();
    });

    it('requires missing amount or renewalDate to be filled before approval, then creates subscription once', async () => {
        const cand = await SubscriptionCandidate.create({
            userId: USER_A,
            messageId: 'msg-missing',
            vendorName: 'Notion',
            confidenceScore: 62,
            signals: ['Matched vendor: Notion'],
            extractedData: {
                amount: null,
                currency: 'USD',
                billingCycle: 'monthly',
                renewalDate: null,
            },
            status: 'PENDING',
        });

        const failRes = await request(app)
            .post(`/api/gmail/candidates/${cand._id}/approve`)
            .set('Authorization', `Bearer ${tokens[USER_A]}`)
            .send({});

        expect(failRes.status).toBe(400);
        expect(failRes.body.missingFields).toEqual(expect.arrayContaining(['amount', 'renewalDate']));
        expect(await Subscription.countDocuments({ userId: USER_A })).toBe(0);

        // Concurrent double-click approval with confirmed overrides must still create only 1 Subscription.
        const [res1, res2] = await Promise.all([
            request(app)
                .post(`/api/gmail/candidates/${cand._id}/approve`)
                .set('Authorization', `Bearer ${tokens[USER_A]}`)
                .send({
                    name: 'Notion Plus',
                    amount: 10,
                    currency: 'USD',
                    billingCycle: 'monthly',
                    category: 'productivity',
                    renewalDate: '2026-12-30',
                }),
            request(app)
                .post(`/api/gmail/candidates/${cand._id}/approve`)
                .set('Authorization', `Bearer ${tokens[USER_A]}`)
                .send({
                    name: 'Notion Plus',
                    amount: 10,
                    currency: 'USD',
                    billingCycle: 'monthly',
                    category: 'productivity',
                    renewalDate: '2026-12-30',
                }),
        ]);

        expect(res1.status).toBe(200);
        expect(res2.status).toBe(200);
        expect([res1.body.alreadyProcessed, res2.body.alreadyProcessed].sort()).toEqual([false, true]);
        expect(await Subscription.countDocuments({ userId: USER_A })).toBe(1);

        const updatedCand = await SubscriptionCandidate.findById(cand._id).lean();
        expect(updatedCand.status).toBe('APPROVED');
    });

    it('marks candidate MERGED when matching existing subscription already exists and enforces ownership', async () => {
        await Subscription.create({
            userId: USER_A,
            name: 'Disney+',
            amount: 11.99,
            currency: 'USD',
            billingCycle: 'monthly',
            renewalDate: new Date('2026-12-25T00:00:00.000Z'),
        });

        const cand = await SubscriptionCandidate.create({
            userId: USER_A,
            messageId: 'msg-dup',
            vendorName: 'Disney+',
            confidenceScore: 91,
            extractedData: {
                amount: 11.99,
                currency: 'USD',
                billingCycle: 'monthly',
                renewalDate: new Date('2026-12-25T00:00:00.000Z'),
            },
            status: 'PENDING',
        });

        // User B cannot access User A's candidate.
        const forbiddenApprove = await request(app)
            .post(`/api/gmail/candidates/${cand._id}/approve`)
            .set('Authorization', `Bearer ${tokens[USER_B]}`)
            .send({});
        expect(forbiddenApprove.status).toBe(404);

        const mergeRes = await request(app)
            .post(`/api/gmail/candidates/${cand._id}/approve`)
            .set('Authorization', `Bearer ${tokens[USER_A]}`)
            .send({});

        expect(mergeRes.status).toBe(200);
        expect(mergeRes.body.merged).toBe(true);
        expect(mergeRes.body.candidate.status).toBe('MERGED');
        expect(await Subscription.countDocuments({ userId: USER_A })).toBe(1);
    });

    it('marks rejected candidates REJECTED and does not recreate them on subsequent scans of same messageId', async () => {
        const cand = await SubscriptionCandidate.create({
            userId: USER_A,
            messageId: 'msg-reject-me',
            vendorName: 'Adobe',
            confidenceScore: 70,
            extractedData: {
                amount: 19.99,
                currency: 'USD',
                billingCycle: 'monthly',
                renewalDate: new Date('2026-12-29T00:00:00.000Z'),
            },
            status: 'PENDING',
        });

        const rejectRes = await request(app)
            .post(`/api/gmail/candidates/${cand._id}/reject`)
            .set('Authorization', `Bearer ${tokens[USER_A]}`);

        expect(rejectRes.status).toBe(200);
        expect(rejectRes.body.candidate.status).toBe('REJECTED');
        expect(await Subscription.countDocuments({ userId: USER_A })).toBe(0);

        // Rescanning the same messageId must skip and keep status REJECTED.
        const rescanResult = await saveCandidates(
            [parsedSample({ messageId: 'msg-reject-me', vendorName: 'Adobe' })],
            USER_A
        );
        expect(rescanResult.saved).toBe(0);
        expect(rescanResult.skipped).toBe(1);

        const afterRescan = await SubscriptionCandidate.findById(cand._id).lean();
        expect(afterRescan.status).toBe('REJECTED');

        const pendingRes = await request(app)
            .get('/api/gmail/candidates?status=PENDING')
            .set('Authorization', `Bearer ${tokens[USER_A]}`);
        expect(pendingRes.body.count).toBe(0);
    });

    it('supports batch approval and reports partial failures cleanly', async () => {
        const c1 = await SubscriptionCandidate.create({
            userId: USER_A,
            messageId: 'msg-b1',
            vendorName: 'Figma',
            confidenceScore: 90,
            extractedData: {
                amount: 15,
                currency: 'USD',
                billingCycle: 'monthly',
                renewalDate: new Date('2026-12-29T00:00:00.000Z'),
            },
            status: 'PENDING',
        });
        const c2 = await SubscriptionCandidate.create({
            userId: USER_A,
            messageId: 'msg-b2',
            vendorName: 'Unknown Tool',
            confidenceScore: 45,
            extractedData: {
                amount: null,
                currency: 'USD',
                billingCycle: 'monthly',
                renewalDate: null,
            },
            status: 'PENDING',
        });

        const batchRes = await request(app)
            .post('/api/gmail/candidates/batch-approve')
            .set('Authorization', `Bearer ${tokens[USER_A]}`)
            .send({ candidateIds: [c1._id, c2._id] });

        expect(batchRes.status).toBe(200);
        expect(batchRes.body.approved).toHaveLength(1);
        expect(batchRes.body.failed).toHaveLength(1);
        expect(batchRes.body.failed[0].missingFields).toEqual(
            expect.arrayContaining(['amount', 'renewalDate'])
        );
        expect(await Subscription.countDocuments({ userId: USER_A })).toBe(1);
    });
});
