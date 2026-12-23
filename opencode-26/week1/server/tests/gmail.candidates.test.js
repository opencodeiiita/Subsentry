import { describe, it, expect, beforeEach, vi } from 'vitest';
import mongoose from 'mongoose';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { Subscription } from '../src/models/Subscription.js';
import { SubscriptionCandidate } from '../src/models/SubscriptionCandidate.js';
import { saveCandidates } from '../src/services/subscriptionSaver.js';

const verifyTokenMock = vi.hoisted(() => vi.fn());

vi.mock('@clerk/backend', () => ({
  verifyToken: verifyTokenMock,
}));

const app = createApp();

describe('Gmail Candidate Review UI & Approval API (#512)', () => {
  let candidates;
  let subscriptions;

  beforeEach(() => {
    process.env.CLERK_SECRET_KEY = 'sk_test_mock_key';
    candidates = [];
    subscriptions = [];

    verifyTokenMock.mockImplementation(async (token) => {
      if (token === 'token-user-a') return { sub: 'user_a' };
      if (token === 'token-user-b') return { sub: 'user_b' };
      throw new Error('Invalid token');
    });

    vi.spyOn(SubscriptionCandidate, 'find').mockImplementation((filter = {}) => {
      const matched = candidates
        .filter((c) => {
          if (filter.userId && c.userId !== filter.userId) return false;
          if (filter.status && c.status !== filter.status) return false;
          return true;
        })
        .sort((a, b) => (b.confidenceScore || 0) - (a.confidenceScore || 0));

      return {
        select() {
          return this;
        },
        sort() {
          return this;
        },
        lean: async () => matched,
      };
    });

    vi.spyOn(SubscriptionCandidate, 'findOne').mockImplementation(async (filter = {}) => {
      return (
        candidates.find((c) => {
          if (filter._id && String(c._id) !== String(filter._id)) return false;
          if (filter.userId && c.userId !== filter.userId) return false;
          if (filter.messageId && c.messageId !== filter.messageId) return false;
          return true;
        }) || null
      );
    });

    vi.spyOn(SubscriptionCandidate, 'findOneAndUpdate').mockImplementation(async (filter, update) => {
      const found = candidates.find((c) => {
        if (filter._id && String(c._id) !== String(filter._id)) return false;
        if (filter.userId && c.userId !== filter.userId) return false;
        if (filter.status && c.status !== filter.status) return false;
        return true;
      });
      if (!found) return null;

      if (update.$set) {
        for (const [key, value] of Object.entries(update.$set)) {
          if (key.startsWith('extractedData.')) {
            const subKey = key.replace('extractedData.', '');
            found.extractedData = { ...(found.extractedData || {}), [subKey]: value };
          } else {
            found[key] = value;
          }
        }
      }
      return found;
    });

    vi.spyOn(SubscriptionCandidate, 'create').mockImplementation(async (doc) => {
      const created = { _id: new mongoose.Types.ObjectId(), ...doc };
      candidates.push(created);
      return created;
    });

    vi.spyOn(Subscription, 'findOne').mockImplementation(async (filter = {}) => {
      return (
        subscriptions.find((s) => {
          if (filter.userId && s.userId !== filter.userId) return false;
          if (filter.name?.$regex && !filter.name.$regex.test(s.name)) return false;
          if (filter.amount !== undefined && s.amount !== filter.amount) return false;
          return true;
        }) || null
      );
    });

    vi.spyOn(Subscription, 'create').mockImplementation(async (doc) => {
      const created = { _id: new mongoose.Types.ObjectId(), ...doc };
      subscriptions.push(created);
      return created;
    });
  });

  it('lists only the authenticated user pending candidates without exposing email body', async () => {
    candidates.push(
      {
        _id: new mongoose.Types.ObjectId(),
        userId: 'user_a',
        messageId: 'msg-1',
        vendorName: 'Netflix',
        confidenceScore: 92,
        signals: ['Receipt keyword in subject'],
        extractedData: { amount: 15.99, currency: 'USD', billingCycle: 'monthly', renewalDate: '2027-01-15T00:00:00.000Z' },
        status: 'PENDING',
        metadata: { originalSubject: 'Your Netflix receipt', originalSender: 'info@netflix.com', emailTimestamp: new Date() },
      },
      {
        _id: new mongoose.Types.ObjectId(),
        userId: 'user_b',
        messageId: 'msg-2',
        vendorName: 'Hulu',
        confidenceScore: 80,
        signals: [],
        extractedData: {},
        status: 'PENDING',
        metadata: {},
      }
    );

    const res = await request(app)
      .get('/api/gmail/candidates?status=PENDING')
      .set('Authorization', 'Bearer token-user-a');

    expect(res.status).toBe(200);
    expect(res.body.count).toBe(1);
    expect(res.body.candidates[0].vendorName).toBe('Netflix');
    expect(res.body.candidates[0].body).toBeUndefined();
  });

  it('blocks approval when amount or renewalDate is missing, then approves idempotently once supplied', async () => {
    const id = new mongoose.Types.ObjectId();
    candidates.push({
      _id: id,
      userId: 'user_a',
      messageId: 'msg-missing',
      vendorName: 'Notion',
      confidenceScore: 70,
      signals: ['Known vendor domain'],
      extractedData: {},
      status: 'PENDING',
      metadata: {},
    });

    const missingRes = await request(app)
      .post(`/api/gmail/candidates/${id}/approve`)
      .set('Authorization', 'Bearer token-user-a')
      .send({});

    expect(missingRes.status).toBe(400);
    expect(missingRes.body.missingFields).toEqual(expect.arrayContaining(['amount', 'renewalDate']));
    expect(subscriptions).toHaveLength(0);

    const approveRes1 = await request(app)
      .post(`/api/gmail/candidates/${id}/approve`)
      .set('Authorization', 'Bearer token-user-a')
      .send({ amount: 10, currency: 'USD', billingCycle: 'monthly', renewalDate: '2027-01-20' });

    expect(approveRes1.status).toBe(200);
    expect(approveRes1.body.created).toBe(true);
    expect(subscriptions).toHaveLength(1);

    // Double-click / repeat approval must be idempotent
    const approveRes2 = await request(app)
      .post(`/api/gmail/candidates/${id}/approve`)
      .set('Authorization', 'Bearer token-user-a')
      .send({ amount: 10, renewalDate: '2027-01-20' });

    expect(approveRes2.status).toBe(200);
    expect(approveRes2.body.alreadyProcessed).toBe(true);
    expect(subscriptions).toHaveLength(1);
  });

  it('marks candidate MERGED when a matching subscription already exists', async () => {
    const id = new mongoose.Types.ObjectId();
    subscriptions.push({
      _id: new mongoose.Types.ObjectId(),
      userId: 'user_a',
      name: 'Spotify',
      amount: 9.99,
      currency: 'USD',
      billingCycle: 'monthly',
    });
    candidates.push({
      _id: id,
      userId: 'user_a',
      messageId: 'msg-dupe',
      vendorName: 'Spotify',
      confidenceScore: 88,
      extractedData: { amount: 9.99, currency: 'USD', billingCycle: 'monthly', renewalDate: '2027-01-10' },
      status: 'PENDING',
    });

    const res = await request(app)
      .post(`/api/gmail/candidates/${id}/approve`)
      .set('Authorization', 'Bearer token-user-a')
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.merged).toBe(true);
    expect(candidates[0].status).toBe('MERGED');
    expect(subscriptions).toHaveLength(1);
  });

  it('keeps rejected candidates REJECTED on subsequent scans of the same messageId', async () => {
    const id = new mongoose.Types.ObjectId();
    candidates.push({
      _id: id,
      userId: 'user_a',
      messageId: 'msg-reject',
      vendorName: 'SpamApp',
      confidenceScore: 55,
      extractedData: { amount: 5, renewalDate: '2027-01-12' },
      status: 'PENDING',
    });

    const rejectRes = await request(app)
      .post(`/api/gmail/candidates/${id}/reject`)
      .set('Authorization', 'Bearer token-user-a');

    expect(rejectRes.status).toBe(200);
    expect(candidates[0].status).toBe('REJECTED');

    const rescan = await saveCandidates(
      [
        {
          parsed: true,
          messageId: 'msg-reject',
          vendorName: 'SpamApp',
          confidenceScore: 85,
          extractedData: { amount: 5, renewalDate: '2027-01-12' },
        },
      ],
      'user_a'
    );

    expect(rescan.saved).toBe(0);
    expect(rescan.skipped).toBe(1);
    expect(candidates[0].status).toBe('REJECTED');
  });

  it('supports batch-approve across multiple candidates', async () => {
    const id1 = new mongoose.Types.ObjectId();
    const id2 = new mongoose.Types.ObjectId();
    candidates.push(
      {
        _id: id1,
        userId: 'user_a',
        messageId: 'msg-b1',
        vendorName: 'Linear',
        confidenceScore: 90,
        extractedData: { amount: 8, currency: 'USD', billingCycle: 'monthly', renewalDate: '2027-01-05' },
        status: 'PENDING',
      },
      {
        _id: id2,
        userId: 'user_a',
        messageId: 'msg-b2',
        vendorName: 'Figma',
        confidenceScore: 85,
        extractedData: {}, // missing amount & renewalDate
        status: 'PENDING',
      }
    );

    const res = await request(app)
      .post('/api/gmail/candidates/batch-approve')
      .set('Authorization', 'Bearer token-user-a')
      .send({ candidateIds: [String(id1), String(id2)] });

    expect(res.status).toBe(200);
    expect(res.body.approved).toBe(1);
    expect(res.body.errors).toBe(1);
    expect(subscriptions).toHaveLength(1);
  });
});
