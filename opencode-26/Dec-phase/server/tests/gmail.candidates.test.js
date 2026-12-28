import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    candidates: { find: vi.fn(), findOne: vi.fn(), findOneAndUpdate: vi.fn(), updateOne: vi.fn(), create: vi.fn() },
    subscriptions: { findOne: vi.fn(), findOneAndUpdate: vi.fn(), exists: vi.fn() },
}));

vi.mock('../src/models/SubscriptionCandidate.js', () => ({ SubscriptionCandidate: mocks.candidates }));
vi.mock('../src/models/Subscription.js', () => ({ Subscription: mocks.subscriptions }));

import {
    approveCandidate, CandidateReviewError, listCandidates, rejectCandidate, saveCandidates,
} from '../src/services/subscriptionSaver.js';

const id = '0123456789abcdef01234567';
const otherId = '0123456789abcdef01234568';
const lean = (value) => ({ lean: async () => value && structuredClone(value) });
const candidate = (candidateId = id) => ({
    _id: candidateId, userId: 'owner', messageId: candidateId, vendorName: 'Example+',
    confidenceScore: 90, status: 'PENDING', signals: ['Receipt subject'],
    extractedData: { amount: 12, currency: 'USD', billingCycle: 'monthly', renewalDate: '2027-01-15' },
    metadata: { originalSender: 'sender@example.com', originalSubject: 'Receipt', body: 'private' },
});

let rows;
let subs;
beforeEach(() => {
    vi.resetAllMocks();
    rows = new Map([[id, candidate()]]);
    subs = new Map();
    mocks.candidates.find.mockImplementation(({ userId, status }) => ({
        sort: () => ({ lean: async () => [...rows.values()].filter((r) => r.userId === userId && r.status === status) }),
    }));
    mocks.candidates.findOne.mockImplementation((query) => {
        const row = query._id ? rows.get(String(query._id)) :
            [...rows.values()].find((r) => r.messageId === query.messageId);
        const found = row?.userId === query.userId ? row : null;
        return { ...lean(found), then: (resolve, reject) => Promise.resolve(found).then(resolve, reject) };
    });
    mocks.candidates.findOneAndUpdate.mockImplementation((query, update) => {
        const row = rows.get(String(query._id));
        if (!row || row.userId !== query.userId || row.status !== query.status) return lean(null);
        Object.assign(row, update.$set);
        return lean(row);
    });
    mocks.candidates.updateOne.mockImplementation(async (query, update) => {
        const row = rows.get(String(query._id));
        if (row?.userId === query.userId && row.status === query.status) {
            Object.assign(row, update.$set);
            delete row.subscriptionId;
        }
    });
    mocks.subscriptions.findOne.mockImplementation(async (query) => {
        if (query._id) return subs.get(String(query._id)) || null;
        return [...subs.values()].find((s) => s.userId === query.userId &&
            query.name.$regex.test(s.name) && (query.amount === undefined || s.amount === query.amount) &&
            (!query.currency || s.currency === query.currency)) || null;
    });
    mocks.subscriptions.findOneAndUpdate.mockImplementation(async (query, update) => {
        const key = String(query._id);
        if (!subs.has(key)) subs.set(key, { _id: key, ...update.$setOnInsert });
        return subs.get(key);
    });
    mocks.subscriptions.exists.mockImplementation(async (query) => subs.has(String(query._id)));
});

describe('candidate review', () => {
    it('lists only the owner’s candidates and omits email bodies', async () => {
        const list = await listCandidates('owner');
        expect(list).toHaveLength(1);
        expect(list[0].metadata).not.toHaveProperty('body');
        expect(await listCandidates('other')).toEqual([]);
        await expect(listCandidates('owner', 'INVALID')).rejects.toBeInstanceOf(CandidateReviewError);
        await expect(approveCandidate('other', id)).rejects.toMatchObject({ status: 404 });
    });

    it('requires missing amount and renewal date before creating a subscription', async () => {
        rows.get(id).extractedData = {};
        await expect(approveCandidate('owner', id)).rejects.toMatchObject({
            status: 400, details: { missingFields: ['amount', 'renewalDate'] },
        });
        expect(subs.size).toBe(0);
        expect(rows.get(id).status).toBe('PENDING');
    });

    it('approves once and merges equivalent candidates without treating regex characters specially', async () => {
        rows.set(otherId, candidate(otherId));
        const first = await approveCandidate('owner', id, { category: 'finance' });
        expect(first.status).toBe('APPROVED');
        expect((await approveCandidate('owner', id)).status).toBe('APPROVED');
        expect((await approveCandidate('owner', otherId)).status).toBe('MERGED');
        expect(subs.size).toBe(1);
        expect([...subs.values()][0]).toMatchObject({ name: 'Example+', category: 'finance', sourceCandidateId: id });
    });

    it('prevents duplicate subscriptions on concurrent approval', async () => {
        await Promise.allSettled([approveCandidate('owner', id), approveCandidate('owner', id)]);
        expect(subs.size).toBe(1);
        expect((await approveCandidate('owner', id)).status).toBe('APPROVED');
    });

    it('restores pending status if subscription persistence fails', async () => {
        mocks.subscriptions.findOneAndUpdate.mockRejectedValueOnce(new Error('database unavailable'));
        await expect(approveCandidate('owner', id)).rejects.toThrow('database unavailable');
        expect(rows.get(id).status).toBe('PENDING');
        expect(subs.size).toBe(0);
    });

    it('keeps rejections on rescan and prevents later approval', async () => {
        expect((await rejectCandidate('owner', id)).status).toBe('REJECTED');
        expect((await rejectCandidate('owner', id)).status).toBe('REJECTED');
        await expect(approveCandidate('owner', id)).rejects.toMatchObject({ status: 409 });
        const result = await saveCandidates([{ parsed: true, vendorName: 'Example+', messageId: id, confidenceScore: 90 }], 'owner');
        expect(result.skipped).toBe(1);
        expect(mocks.candidates.create).not.toHaveBeenCalled();
    });
});

