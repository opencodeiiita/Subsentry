import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../src/app.js';
import { Subscription } from '../src/models/Subscription.js';
import { SubscriptionCandidate } from '../src/models/SubscriptionCandidate.js';
import { saveCandidates } from '../src/services/subscriptionSaver.js';
import { SUBSCRIPTION_STATUS } from '../src/constants/subscription.constants.js';
import { startDb, stopDb } from './helpers/testDb.js';

const ALICE = 'user_alice';
const BOB = 'user_bob';
const tokens = {};

const candidateSeed = (overrides = {}) => ({
  userId: ALICE,
  messageId: `msg_${Math.random().toString(36).slice(2, 10)}`,
  vendorName: 'Netflix',
  rawVendor: 'Netflix, Inc.',
  confidenceScore: 91,
  extractedData: {
    amount: 15.99,
    currency: 'USD',
    billingCycle: 'monthly',
    renewalDate: new Date('2026-12-28T00:00:00.000Z'),
    transactionType: ['renewal'],
  },
  status: 'PENDING',
  signals: ["Found 'renewal' in subject", 'Recognized vendor Netflix'],
  metadata: {
    originalSubject: 'Your Netflix subscription receipt',
    originalSender: 'info@account.netflix.com',
    emailTimestamp: new Date('2026-12-21T08:30:00.000Z'),
  },
  ...overrides,
});

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  vi.stubEnv('CLERK_JWT_KEY', await exportSPKI(publicKey));
  vi.stubEnv('CLERK_SECRET_KEY', undefined);
  vi.stubEnv('CLERK_AUTHORIZED_PARTIES', 'http://localhost:3000');
  vi.stubEnv('CLERK_CLOCK_SKEW_MS', '5000');
  await startDb();
  await SubscriptionCandidate.init();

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
  await Promise.all([SubscriptionCandidate.deleteMany({}), Subscription.deleteMany({})]);
});

const asUser = (method, path, user = ALICE) =>
  request(app)[method](path).set('Authorization', `Bearer ${tokens[user]}`);

describe('Gmail Candidate Review UI & Approval API (#512)', () => {
  it('saves only selectedMessageIds as PENDING candidates without creating active Subscriptions', async () => {
    const parsedEmails = [
      {
        parsed: true,
        messageId: 'msg-selected',
        vendorName: 'Spotify',
        rawVendor: 'Spotify AB',
        confidenceScore: 88,
        extractedData: {
          amount: 11.99,
          currency: 'USD',
          billingCycle: 'monthly',
          renewalDate: new Date('2026-12-30T00:00:00.000Z'),
        },
        signals: ['Matched Spotify billing'],
        originalSubject: 'Your Spotify Premium receipt',
        originalSender: 'no-reply@spotify.com',
        emailTimestamp: new Date('2026-12-20T12:00:00.000Z'),
      },
      {
        parsed: true,
        messageId: 'msg-unselected',
        vendorName: 'Notion',
        rawVendor: 'Notion Labs',
        confidenceScore: 85,
        extractedData: {
          amount: 10,
          currency: 'USD',
          billingCycle: 'monthly',
          renewalDate: new Date('2026-12-29T00:00:00.000Z'),
        },
        signals: ['Matched Notion invoice'],
        originalSubject: 'Notion Invoice',
        originalSender: 'team@makenotion.com',
        emailTimestamp: new Date('2026-12-20T12:00:00.000Z'),
      },
    ];

    const saveRes = await asUser('post', '/api/gmail/save', ALICE)
      .send({ parsedEmails, selectedMessageIds: ['msg-selected'] })
      .expect(200);

    expect(saveRes.body).toMatchObject({ success: true, saved: 1 });
    expect(await Subscription.countDocuments()).toBe(0);

    const listRes = await asUser('get', '/api/gmail/candidates?status=PENDING', ALICE).expect(200);
    expect(listRes.body.count).toBe(1);
    expect(listRes.body.candidates[0]).toMatchObject({
      vendorName: 'Spotify',
      confidenceScore: 88,
      signals: ['Matched Spotify billing'],
      status: 'PENDING',
      metadata: {
        originalSubject: 'Your Spotify Premium receipt',
        originalSender: 'no-reply@spotify.com',
      },
    });
    expect(listRes.body.candidates[0].body).toBeUndefined();
  });

  it('requires amount and renewalDate before approval and keeps candidate PENDING on validation failure', async () => {
    const incomplete = await SubscriptionCandidate.create(
      candidateSeed({
        vendorName: 'Dropbox',
        extractedData: { currency: 'USD', billingCycle: 'monthly' },
      })
    );

    const failRes = await asUser('post', `/api/gmail/candidates/${incomplete.id}/approve`, ALICE)
      .send({})
      .expect(400);

    expect(failRes.body.missingFields).toEqual(expect.arrayContaining(['amount', 'renewalDate']));
    expect(await Subscription.countDocuments()).toBe(0);

    const stillPending = await SubscriptionCandidate.findById(incomplete.id).lean();
    expect(stillPending.status).toBe('PENDING');

    const okRes = await asUser('post', `/api/gmail/candidates/${incomplete.id}/approve`, ALICE)
      .send({
        name: 'Dropbox Plus',
        amount: 11.99,
        currency: 'USD',
        billingCycle: 'monthly',
        category: 'productivity',
        renewalDate: '2026-12-29',
      })
      .expect(200);

    expect(okRes.body).toMatchObject({ status: 'APPROVED', idempotent: false });
    expect(okRes.body.subscription).toMatchObject({
      userId: ALICE,
      name: 'Dropbox Plus',
      amount: 11.99,
      category: 'productivity',
      source: 'gmail',
      status: SUBSCRIPTION_STATUS.ACTIVE,
    });
  });

  it('enforces idempotent double-click approvals and marks duplicates as MERGED', async () => {
    const candidate = await SubscriptionCandidate.create(candidateSeed({ vendorName: 'Disney+' }));

    const [r1, r2] = await Promise.all([
      asUser('post', `/api/gmail/candidates/${candidate.id}/approve`, ALICE).send({}),
      asUser('post', `/api/gmail/candidates/${candidate.id}/approve`, ALICE).send({}),
    ]);

    expect([r1.status, r2.status]).toEqual([200, 200]);
    expect([r1.body.idempotent, r2.body.idempotent].sort()).toEqual([false, true]);
    expect(await Subscription.countDocuments({ userId: ALICE, name: 'Disney+' })).toBe(1);

    // A second email candidate for the same existing subscription should mark MERGED cleanly.
    const dupCandidate = await SubscriptionCandidate.create(
      candidateSeed({ vendorName: 'Disney+', messageId: 'msg-disney-2' })
    );
    const mergeRes = await asUser('post', `/api/gmail/candidates/${dupCandidate.id}/approve`, ALICE)
      .send({})
      .expect(200);

    expect(mergeRes.body).toMatchObject({ status: 'MERGED', idempotent: false });
    expect(await Subscription.countDocuments({ userId: ALICE, name: 'Disney+' })).toBe(1);
  });

  it('rejects candidates cleanly and keeps them rejected on subsequent scans of the same messageId', async () => {
    const rejected = await SubscriptionCandidate.create(
      candidateSeed({ messageId: 'msg-noise-1', vendorName: 'GitHub' })
    );

    const rejRes = await asUser('post', `/api/gmail/candidates/${rejected.id}/reject`, ALICE)
      .send({})
      .expect(200);
    expect(rejRes.body.candidate.status).toBe('REJECTED');

    // Re-scanning the exact same messageId must not revert status back to PENDING.
    const rescan = await saveCandidates(
      [
        {
          parsed: true,
          messageId: 'msg-noise-1',
          vendorName: 'GitHub',
          confidenceScore: 95,
          extractedData: { amount: 4, currency: 'USD', billingCycle: 'monthly', renewalDate: new Date() },
          signals: ['GitHub receipt'],
        },
      ],
      ALICE
    );

    expect(rescan).toMatchObject({ saved: 0, skipped: 1 });
    const pendingList = await asUser('get', '/api/gmail/candidates?status=PENDING', ALICE).expect(200);
    expect(pendingList.body.count).toBe(0);
  });

  it('supports batch-approve and enforces strict per-user ownership isolation', async () => {
    const [a1, a2, bobCand] = await SubscriptionCandidate.create([
      candidateSeed({ vendorName: 'Canva', extractedData: { amount: 12.99, renewalDate: new Date('2026-12-27') } }),
      candidateSeed({ vendorName: 'Missing Price', extractedData: {} }),
      candidateSeed({ userId: BOB, vendorName: 'Bob Private' }),
    ]);

    // Bob cannot view, approve, or reject Alice's candidate.
    await request(app).get('/api/gmail/candidates').expect(401);
    const bobList = await asUser('get', '/api/gmail/candidates?status=PENDING', BOB).expect(200);
    expect(bobList.body.candidates.map((c) => c.vendorName)).toEqual(['Bob Private']);

    await asUser('post', `/api/gmail/candidates/${a1.id}/approve`, BOB).send({}).expect(404);
    await asUser('post', `/api/gmail/candidates/${a1.id}/reject`, BOB).send({}).expect(404);
    await asUser('post', `/api/gmail/candidates/not-an-id/approve`, ALICE).send({}).expect(400);

    const batchRes = await asUser('post', '/api/gmail/candidates/batch-approve', ALICE)
      .send({
        candidateIds: [a1.id, a2.id, bobCand.id, new mongoose.Types.ObjectId().toString()],
      })
      .expect(200);

    expect(batchRes.body).toMatchObject({
      success: true,
      approved: 1,
      failed: 3,
    });
    expect(await Subscription.countDocuments({ userId: ALICE })).toBe(1);
    expect(await Subscription.countDocuments({ userId: BOB })).toBe(0);
  });
});
