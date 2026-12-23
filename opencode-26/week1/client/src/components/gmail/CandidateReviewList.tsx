'use client';

import { useAuth } from '@clerk/nextjs';
import { useCallback, useEffect, useState } from 'react';

const API_BASE_URL =
  process.env.NEXT_PUBLIC_API_URL || 'http://localhost:5000';

export type CandidateStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'MERGED';

export type SubscriptionCandidateItem = {
  _id: string;
  messageId: string;
  vendorName: string;
  rawVendor?: string;
  vendorIcon?: string;
  confidenceScore: number;
  status: CandidateStatus;
  signals?: string[];
  extractedData?: {
    amount?: number;
    currency?: string;
    billingCycle?: string;
    renewalDate?: string;
  };
  metadata?: {
    originalSubject?: string;
    originalSender?: string;
    emailTimestamp?: string;
  };
};

type CandidateDraft = {
  name: string;
  amount: string;
  currency: string;
  billingCycle: string;
  category: string;
  renewalDate: string;
};

const STATUS_TABS: CandidateStatus[] = ['PENDING', 'APPROVED', 'MERGED', 'REJECTED'];

const BILLING_CYCLE_OPTIONS = ['monthly', 'yearly', 'weekly', 'custom'];
const CATEGORY_OPTIONS = [
  'entertainment',
  'music',
  'education',
  'productivity',
  'finance',
  'health',
  'other',
];

function toDateInputValue(value?: string): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString().slice(0, 10);
}

function getConfidenceClass(score: number): string {
  if (score >= 80) {
    return 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300';
  }
  if (score >= 60) {
    return 'border-amber-500/30 bg-amber-500/15 text-amber-300';
  }
  return 'border-white/20 bg-white/10 text-gray-300';
}

function buildDraft(candidate: SubscriptionCandidateItem): CandidateDraft {
  return {
    name: candidate.vendorName || '',
    amount:
      candidate.extractedData?.amount !== undefined &&
      candidate.extractedData?.amount !== null
        ? String(candidate.extractedData.amount)
        : '',
    currency: (candidate.extractedData?.currency || 'USD').toUpperCase(),
    billingCycle: candidate.extractedData?.billingCycle || 'monthly',
    category: 'other',
    renewalDate: toDateInputValue(candidate.extractedData?.renewalDate),
  };
}

export default function CandidateReviewList({
  refreshKey = 0,
}: {
  refreshKey?: number;
}) {
  const { getToken } = useAuth();
  const [statusFilter, setStatusFilter] = useState<CandidateStatus>('PENDING');
  const [candidates, setCandidates] = useState<SubscriptionCandidateItem[]>([]);
  const [drafts, setDrafts] = useState<Record<string, CandidateDraft>>({});
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [actionId, setActionId] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'success' | 'error'; message: string } | null>(null);

  const loadCandidates = useCallback(async () => {
    setLoading(true);
    setFeedback(null);
    try {
      const token = await getToken?.();
      if (!token) {
        setCandidates([]);
        return;
      }

      const res = await fetch(
        `${API_BASE_URL}/api/gmail/candidates?status=${encodeURIComponent(statusFilter)}`,
        {
          headers: { Authorization: `Bearer ${token}` },
        }
      );
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || 'Failed to load candidates');
      }

      const list: SubscriptionCandidateItem[] = Array.isArray(data.candidates)
        ? data.candidates
        : [];
      setCandidates(list);
      setSelectedIds([]);

      const nextDrafts: Record<string, CandidateDraft> = {};
      for (const item of list) {
        nextDrafts[item._id] = buildDraft(item);
      }
      setDrafts(nextDrafts);
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Failed to load candidates',
      });
    } finally {
      setLoading(false);
    }
  }, [getToken, statusFilter]);

  useEffect(() => {
    void loadCandidates();
  }, [loadCandidates, refreshKey]);

  const updateDraft = (id: string, field: keyof CandidateDraft, value: string) => {
    setDrafts((prev) => ({
      ...prev,
      [id]: {
        ...(prev[id] || {
          name: '',
          amount: '',
          currency: 'USD',
          billingCycle: 'monthly',
          category: 'other',
          renewalDate: '',
        }),
        [field]: value,
      },
    }));
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const approveSingle = async (candidate: SubscriptionCandidateItem) => {
    const draft = drafts[candidate._id] || buildDraft(candidate);
    const missing: string[] = [];
    if (!draft.name.trim()) missing.push('name');
    if (draft.amount.trim() === '' || Number.isNaN(Number(draft.amount)) || Number(draft.amount) < 0) {
      missing.push('amount');
    }
    if (!draft.renewalDate.trim()) missing.push('renewal date');

    if (missing.length > 0) {
      setFeedback({
        tone: 'error',
        message: `Please fill in ${missing.join(', ')} for "${candidate.vendorName}" before approving.`,
      });
      return;
    }

    setActionId(candidate._id);
    setFeedback(null);
    try {
      const token = await getToken?.();
      if (!token) throw new Error('Sign in to approve candidates.');

      const res = await fetch(`${API_BASE_URL}/api/gmail/candidates/${candidate._id}/approve`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: draft.name.trim(),
          amount: Number(draft.amount),
          currency: draft.currency.trim().toUpperCase() || 'USD',
          billingCycle: draft.billingCycle,
          category: draft.category,
          renewalDate: draft.renewalDate,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || 'Failed to approve candidate');
      }

      setFeedback({
        tone: 'success',
        message: data.merged
          ? `"${draft.name}" matched an existing subscription and was marked MERGED.`
          : data.alreadyProcessed
            ? `"${draft.name}" was already processed.`
            : `"${draft.name}" approved and added to active subscriptions.`,
      });
      await loadCandidates();
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Failed to approve candidate',
      });
    } finally {
      setActionId(null);
    }
  };

  const rejectSingle = async (candidate: SubscriptionCandidateItem) => {
    setActionId(candidate._id);
    setFeedback(null);
    try {
      const token = await getToken?.();
      if (!token) throw new Error('Sign in to reject candidates.');

      const res = await fetch(`${API_BASE_URL}/api/gmail/candidates/${candidate._id}/reject`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || 'Failed to reject candidate');
      }

      setFeedback({
        tone: 'success',
        message: `"${candidate.vendorName}" rejected. It will not reappear on future scans.`,
      });
      await loadCandidates();
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Failed to reject candidate',
      });
    } finally {
      setActionId(null);
    }
  };

  const approveBatch = async () => {
    if (selectedIds.length === 0) return;

    setBatchBusy(true);
    setFeedback(null);
    try {
      const token = await getToken?.();
      if (!token) throw new Error('Sign in to approve candidates.');

      const overrides: Record<string, Record<string, string | number>> = {};
      for (const id of selectedIds) {
        const draft = drafts[id];
        if (!draft) continue;
        overrides[id] = {
          name: draft.name.trim(),
          ...(draft.amount.trim() !== '' ? { amount: Number(draft.amount) } : {}),
          currency: draft.currency.trim().toUpperCase() || 'USD',
          billingCycle: draft.billingCycle,
          category: draft.category,
          ...(draft.renewalDate.trim() ? { renewalDate: draft.renewalDate } : {}),
        };
      }

      const res = await fetch(`${API_BASE_URL}/api/gmail/candidates/batch-approve`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          candidateIds: selectedIds,
          overrides,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || 'Batch approval failed');
      }

      setFeedback({
        tone: data.errors > 0 ? 'error' : 'success',
        message: `Batch complete: ${data.approved ?? 0} approved, ${data.merged ?? 0} merged, ${data.skipped ?? 0} skipped, ${data.errors ?? 0} errors.`,
      });
      await loadCandidates();
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Batch approval failed',
      });
    } finally {
      setBatchBusy(false);
    }
  };

  return (
    <div className="rounded-2xl border border-white/10 bg-[#0b0f14] p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-white">Candidate Review Queue</h2>
          <p className="text-sm text-gray-400 mt-1">
            Review parsed Gmail candidates and approve only real subscriptions.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {STATUS_TABS.map((tab) => (
            <button
              key={tab}
              onClick={() => setStatusFilter(tab)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                statusFilter === tab
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                  : 'border-white/15 bg-transparent text-gray-400 hover:text-white'
              }`}
            >
              {tab}
            </button>
          ))}
          <button
            onClick={() => void loadCandidates()}
            disabled={loading}
            className="px-3 py-1.5 rounded-lg border border-white/20 text-white text-xs disabled:opacity-50"
          >
            {loading ? 'Loading...' : 'Refresh'}
          </button>
        </div>
      </div>

      {statusFilter === 'PENDING' && candidates.length > 0 && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-[#0f1319] px-4 py-2.5 text-xs">
          <div className="flex items-center gap-3 text-gray-300">
            <button
              onClick={() => setSelectedIds(candidates.map((c) => c._id))}
              className="text-white hover:underline"
            >
              Select all
            </button>
            <button
              onClick={() => setSelectedIds([])}
              className="text-gray-400 hover:text-white"
            >
              Clear
            </button>
            <span>Selected: {selectedIds.length}/{candidates.length}</span>
          </div>
          <button
            onClick={() => void approveBatch()}
            disabled={selectedIds.length === 0 || batchBusy}
            className="px-3 py-1.5 rounded-lg bg-emerald-500 text-black font-semibold disabled:opacity-50"
          >
            {batchBusy ? 'Approving...' : `Approve Selected (${selectedIds.length})`}
          </button>
        </div>
      )}

      {feedback && (
        <div
          className={`mt-4 rounded-xl border px-4 py-2.5 text-sm ${
            feedback.tone === 'success'
              ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-200'
              : 'border-red-500/25 bg-red-500/10 text-red-200'
          }`}
        >
          {feedback.message}
        </div>
      )}

      <div className="mt-4 space-y-3">
        {loading && candidates.length === 0 && (
          <div className="text-sm text-gray-400">Loading candidates...</div>
        )}

        {!loading && candidates.length === 0 && (
          <div className="rounded-xl border border-dashed border-white/10 px-4 py-6 text-center text-sm text-gray-400">
            No {statusFilter.toLowerCase()} candidates found.
          </div>
        )}

        {candidates.map((candidate) => {
          const draft = drafts[candidate._id] || buildDraft(candidate);
          const isPending = candidate.status === 'PENDING';
          const isBusy = actionId === candidate._id || batchBusy;
          const missingAmount = draft.amount.trim() === '';
          const missingDate = draft.renewalDate.trim() === '';

          return (
            <div
              key={candidate._id}
              className="rounded-xl border border-white/10 bg-[#0f1319] p-4 space-y-3"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex items-start gap-3 min-w-0">
                  {isPending && (
                    <input
                      type="checkbox"
                      checked={selectedIds.includes(candidate._id)}
                      onChange={() => toggleSelect(candidate._id)}
                      className="mt-1 accent-emerald-400"
                    />
                  )}
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-white">{candidate.vendorName}</span>
                      <span
                        className={`rounded-full border px-2 py-0.5 text-xs font-medium ${getConfidenceClass(
                          candidate.confidenceScore
                        )}`}
                      >
                        {candidate.confidenceScore}% confidence
                      </span>
                      <span className="rounded-full border border-white/15 px-2 py-0.5 text-xs text-gray-300">
                        {candidate.status}
                      </span>
                    </div>
                    <div className="text-xs text-gray-400 mt-1">
                      {candidate.metadata?.originalSubject || 'No subject'} ·{' '}
                      {candidate.metadata?.originalSender || 'Unknown sender'} ·{' '}
                      {candidate.metadata?.emailTimestamp
                        ? new Date(candidate.metadata.emailTimestamp).toLocaleDateString()
                        : 'Unknown date'}
                    </div>
                  </div>
                </div>

                {isPending && (
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => void approveSingle(candidate)}
                      disabled={isBusy}
                      className="px-3 py-1.5 rounded-lg bg-emerald-500 text-black text-xs font-semibold disabled:opacity-50"
                    >
                      {actionId === candidate._id ? 'Working...' : 'Approve'}
                    </button>
                    <button
                      onClick={() => void rejectSingle(candidate)}
                      disabled={isBusy}
                      className="px-3 py-1.5 rounded-lg border border-red-500/40 text-red-300 text-xs disabled:opacity-50"
                    >
                      Reject
                    </button>
                  </div>
                )}
              </div>

              {candidate.signals && candidate.signals.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {candidate.signals.map((signal, idx) => (
                    <span
                      key={`${candidate._id}-sig-${idx}`}
                      className="rounded-md border border-white/10 bg-white/5 px-2 py-0.5 text-[11px] text-gray-300"
                    >
                      {signal}
                    </span>
                  ))}
                </div>
              )}

              {isPending && (missingAmount || missingDate) && (
                <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                  Required before approval: please fill in{' '}
                  {[missingAmount ? 'amount' : null, missingDate ? 'renewal date' : null]
                    .filter(Boolean)
                    .join(' and ')}
                  .
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2">
                <input
                  type="text"
                  value={draft.name}
                  disabled={!isPending}
                  onChange={(e) => updateDraft(candidate._id, 'name', e.target.value)}
                  placeholder="Name"
                  className="rounded-lg border border-white/10 bg-[#0b0f14] px-2.5 py-1.5 text-xs text-white disabled:opacity-60"
                />
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={draft.amount}
                  disabled={!isPending}
                  onChange={(e) => updateDraft(candidate._id, 'amount', e.target.value)}
                  placeholder="Amount *"
                  className={`rounded-lg border bg-[#0b0f14] px-2.5 py-1.5 text-xs text-white disabled:opacity-60 ${
                    isPending && missingAmount ? 'border-amber-500/50' : 'border-white/10'
                  }`}
                />
                <input
                  type="text"
                  value={draft.currency}
                  disabled={!isPending}
                  onChange={(e) => updateDraft(candidate._id, 'currency', e.target.value)}
                  placeholder="Currency"
                  className="rounded-lg border border-white/10 bg-[#0b0f14] px-2.5 py-1.5 text-xs text-white uppercase disabled:opacity-60"
                />
                <select
                  value={draft.billingCycle}
                  disabled={!isPending}
                  onChange={(e) => updateDraft(candidate._id, 'billingCycle', e.target.value)}
                  className="rounded-lg border border-white/10 bg-[#0b0f14] px-2.5 py-1.5 text-xs text-white disabled:opacity-60"
                >
                  {BILLING_CYCLE_OPTIONS.map((cycle) => (
                    <option key={cycle} value={cycle}>
                      {cycle}
                    </option>
                  ))}
                </select>
                <select
                  value={draft.category}
                  disabled={!isPending}
                  onChange={(e) => updateDraft(candidate._id, 'category', e.target.value)}
                  className="rounded-lg border border-white/10 bg-[#0b0f14] px-2.5 py-1.5 text-xs text-white disabled:opacity-60"
                >
                  {CATEGORY_OPTIONS.map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>
                <input
                  type="date"
                  value={draft.renewalDate}
                  disabled={!isPending}
                  onChange={(e) => updateDraft(candidate._id, 'renewalDate', e.target.value)}
                  className={`rounded-lg border bg-[#0b0f14] px-2.5 py-1.5 text-xs text-white disabled:opacity-60 ${
                    isPending && missingDate ? 'border-amber-500/50' : 'border-white/10'
                  }`}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
