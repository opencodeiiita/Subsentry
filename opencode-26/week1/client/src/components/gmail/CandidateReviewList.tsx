'use client';

import { useAuth } from '@clerk/nextjs';
import { Check, CheckCheck, RefreshCw, Sparkles, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:5000';

export type CandidateStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'MERGED';

export type CandidateRecord = {
  _id: string;
  messageId: string;
  vendorName: string;
  rawVendor?: string;
  confidenceScore: number;
  signals?: string[];
  extractedData?: {
    amount?: number | null;
    currency?: string;
    billingCycle?: string;
    renewalDate?: string | null;
  };
  status: CandidateStatus;
  metadata?: {
    originalSubject?: string | null;
    originalSender?: string | null;
    emailTimestamp?: string | null;
  };
};

type DraftFields = {
  name: string;
  amount: string;
  currency: string;
  billingCycle: string;
  category: string;
  renewalDate: string;
};

type CandidateReviewListProps = {
  refreshTrigger?: number;
  onCandidateResolved?: () => void;
};

const BILLING_OPTIONS = ['monthly', 'yearly', 'weekly', 'custom'];
const CATEGORY_OPTIONS = [
  'entertainment',
  'music',
  'education',
  'productivity',
  'finance',
  'health',
  'other',
];
const STATUS_TABS: CandidateStatus[] = ['PENDING', 'APPROVED', 'MERGED', 'REJECTED'];

function toDateInputValue(rawDate?: string | null): string {
  if (!rawDate) return '';
  const parsed = new Date(rawDate);
  if (Number.isNaN(parsed.getTime())) return '';
  return parsed.toISOString().slice(0, 10);
}

function buildInitialDraft(candidate: CandidateRecord): DraftFields {
  return {
    name: candidate.vendorName || '',
    amount:
      candidate.extractedData?.amount !== null &&
      candidate.extractedData?.amount !== undefined
        ? String(candidate.extractedData.amount)
        : '',
    currency: (candidate.extractedData?.currency || 'USD').toUpperCase(),
    billingCycle: candidate.extractedData?.billingCycle || 'monthly',
    category: 'other',
    renewalDate: toDateInputValue(candidate.extractedData?.renewalDate),
  };
}

function getConfidenceBadge(score: number) {
  if (score >= 80) {
    return {
      label: `${score}% High`,
      className: 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300',
    };
  }
  if (score >= 60) {
    return {
      label: `${score}% Medium`,
      className: 'border-amber-500/30 bg-amber-500/15 text-amber-300',
    };
  }
  return {
    label: `${score}% Review`,
    className: 'border-rose-500/30 bg-rose-500/15 text-rose-300',
  };
}

export default function CandidateReviewList({
  refreshTrigger = 0,
  onCandidateResolved,
}: CandidateReviewListProps) {
  const { getToken } = useAuth();
  const getTokenRef = useRef(getToken);
  useEffect(() => {
    getTokenRef.current = getToken;
  }, [getToken]);

  const [activeStatus, setActiveStatus] = useState<CandidateStatus>('PENDING');
  const [candidates, setCandidates] = useState<CandidateRecord[]>([]);
  const [drafts, setDrafts] = useState<Record<string, DraftFields>>({});
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [banner, setBanner] = useState<{ tone: 'success' | 'error'; text: string } | null>(
    null
  );

  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;

    async function fetchCandidates() {
      try {
        const token = await getTokenRef.current?.();
        if (signal.aborted) return;
        if (!token) {
          setCandidates([]);
          return;
        }

        setLoading(true);
        const res = await fetch(
          `${API_BASE_URL}/api/gmail/candidates?status=${activeStatus}`,
          {
            signal,
            headers: { Authorization: `Bearer ${token}` },
          }
        );
        const data = await res.json();
        if (signal.aborted) return;
        if (!res.ok) {
          throw new Error(data?.error || 'Failed to load candidates');
        }

        const list: CandidateRecord[] = Array.isArray(data.candidates) ? data.candidates : [];
        setCandidates(list);
        setSelectedIds([]);
        setRowErrors({});

        const nextDrafts: Record<string, DraftFields> = {};
        for (const item of list) {
          nextDrafts[item._id] = buildInitialDraft(item);
        }
        setDrafts(nextDrafts);
      } catch (err) {
        if (signal.aborted) return;
        setBanner({
          tone: 'error',
          text: err instanceof Error ? err.message : 'Failed to load candidates',
        });
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    }

    void fetchCandidates();
    return () => controller.abort();
  }, [activeStatus, refreshTrigger, refreshTick]);

  const updateDraft = (id: string, field: keyof DraftFields, value: string) => {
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
    setRowErrors((prev) => {
      if (!prev[id]) return prev;
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
  };

  const getMissingFieldMessage = (draft: DraftFields): string | null => {
    const missing: string[] = [];
    if (!draft.name.trim()) missing.push('vendor name');
    const numericAmount = Number(draft.amount);
    if (!draft.amount.trim() || !Number.isFinite(numericAmount) || numericAmount < 0) {
      missing.push('amount');
    }
    if (!draft.renewalDate.trim()) {
      missing.push('renewal date');
    }
    if (missing.length === 0) return null;
    return `Please enter ${missing.join(' and ')} before approving.`;
  };

  const handleApprove = async (candidateId: string) => {
    if (busyId === candidateId) return;
    const draft = drafts[candidateId];
    if (draft) {
      const validationMsg = getMissingFieldMessage(draft);
      if (validationMsg) {
        setRowErrors((prev) => ({ ...prev, [candidateId]: validationMsg }));
        return;
      }
    }

    setBusyId(candidateId);
    setBanner(null);
    try {
      const token = await getToken?.();
      if (!token) throw new Error('Sign in to approve candidates.');

      const payload = draft
        ? {
            name: draft.name.trim(),
            amount: Number(draft.amount),
            currency: draft.currency.trim().toUpperCase() || 'USD',
            billingCycle: draft.billingCycle,
            category: draft.category,
            renewalDate: draft.renewalDate,
          }
        : {};

      const res = await fetch(`${API_BASE_URL}/api/gmail/candidates/${candidateId}/approve`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || 'Failed to approve candidate');
      }

      setCandidates((prev) => prev.filter((item) => item._id !== candidateId));
      setSelectedIds((prev) => prev.filter((id) => id !== candidateId));
      setBanner({
        tone: 'success',
        text:
          data.status === 'MERGED'
            ? 'Matched existing subscription and marked candidate MERGED.'
            : 'Subscription approved and added to your active list.',
      });
      onCandidateResolved?.();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Approval failed';
      setRowErrors((prev) => ({ ...prev, [candidateId]: message }));
    } finally {
      setBusyId(null);
    }
  };

  const handleReject = async (candidateId: string) => {
    if (busyId === candidateId) return;
    setBusyId(candidateId);
    setBanner(null);
    try {
      const token = await getToken?.();
      if (!token) throw new Error('Sign in to reject candidates.');

      const res = await fetch(`${API_BASE_URL}/api/gmail/candidates/${candidateId}/reject`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || 'Failed to reject candidate');
      }

      setCandidates((prev) => prev.filter((item) => item._id !== candidateId));
      setSelectedIds((prev) => prev.filter((id) => id !== candidateId));
      setBanner({
        tone: 'success',
        text: 'Candidate rejected. Future scans of this email will keep it dismissed.',
      });
      onCandidateResolved?.();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Rejection failed';
      setRowErrors((prev) => ({ ...prev, [candidateId]: message }));
    } finally {
      setBusyId(null);
    }
  };

  const handleBatchApprove = async () => {
    if (batchBusy || selectedIds.length === 0) return;

    const overrides: Record<string, Record<string, unknown>> = {};
    const invalidErrors: Record<string, string> = {};

    for (const id of selectedIds) {
      const draft = drafts[id];
      if (!draft) continue;
      const msg = getMissingFieldMessage(draft);
      if (msg) {
        invalidErrors[id] = msg;
      } else {
        overrides[id] = {
          name: draft.name.trim(),
          amount: Number(draft.amount),
          currency: draft.currency.trim().toUpperCase() || 'USD',
          billingCycle: draft.billingCycle,
          category: draft.category,
          renewalDate: draft.renewalDate,
        };
      }
    }

    if (Object.keys(invalidErrors).length > 0) {
      setRowErrors((prev) => ({ ...prev, ...invalidErrors }));
      setBanner({
        tone: 'error',
        text: 'Fill required amount and renewal date fields on selected cards before batch approval.',
      });
      return;
    }

    setBatchBusy(true);
    setBanner(null);
    try {
      const token = await getToken?.();
      if (!token) throw new Error('Sign in to approve candidates.');

      const res = await fetch(`${API_BASE_URL}/api/gmail/candidates/batch-approve`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ candidateIds: selectedIds, overrides }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || 'Batch approval failed');
      }

      setBanner({
        tone: 'success',
        text: `Batch complete: ${data.approved ?? 0} approved, ${data.merged ?? 0} merged, ${data.failed ?? 0} skipped.`,
      });
      setRefreshTick((tick) => tick + 1);
      onCandidateResolved?.();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Batch approval failed',
      });
    } finally {
      setBatchBusy(false);
    }
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const allPendingSelected = useMemo(
    () => activeStatus === 'PENDING' && candidates.length > 0 && selectedIds.length === candidates.length,
    [activeStatus, candidates.length, selectedIds.length]
  );

  return (
    <div className="rounded-2xl border border-white/10 bg-[#0b0f14] p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-white">Subscription Candidate Review</h2>
          <p className="mt-1 text-sm text-gray-400">
            Inspect parsed email signals, edit missing fields, and approve or reject detected subscriptions.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {STATUS_TABS.map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => setActiveStatus(tab)}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                activeStatus === tab
                  ? 'bg-white text-black'
                  : 'border border-white/15 text-gray-300 hover:border-white/30'
              }`}
            >
              {tab}
            </button>
          ))}

          <button
            type="button"
            onClick={() => setRefreshTick((tick) => tick + 1)}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 px-3 py-1.5 text-xs text-gray-200 hover:border-white/30 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {banner && (
        <div
          className={`mt-4 rounded-xl border px-4 py-2.5 text-sm ${
            banner.tone === 'success'
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
              : 'border-red-500/30 bg-red-500/10 text-red-200'
          }`}
        >
          {banner.text}
        </div>
      )}

      {activeStatus === 'PENDING' && candidates.length > 0 && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/10 bg-[#0f1319] px-4 py-2.5">
          <label className="inline-flex items-center gap-2 text-xs text-gray-300">
            <input
              type="checkbox"
              checked={allPendingSelected}
              onChange={() =>
                setSelectedIds(allPendingSelected ? [] : candidates.map((c) => c._id))
              }
              className="h-4 w-4 accent-emerald-400"
            />
            Select all ({selectedIds.length}/{candidates.length})
          </label>

          <button
            type="button"
            onClick={() => void handleBatchApprove()}
            disabled={batchBusy || selectedIds.length === 0}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-black disabled:opacity-50"
          >
            <CheckCheck className="h-3.5 w-3.5" />
            {batchBusy ? 'Approving...' : `Approve Selected (${selectedIds.length})`}
          </button>
        </div>
      )}

      {loading ? (
        <div className="mt-4 text-sm text-gray-400">Loading candidates...</div>
      ) : candidates.length === 0 ? (
        <div className="mt-4 rounded-xl border border-dashed border-white/10 px-4 py-6 text-center text-sm text-gray-400">
          No {activeStatus.toLowerCase()} subscription candidates right now.
        </div>
      ) : (
        <div className="mt-4 space-y-4">
          {candidates.map((candidate) => {
            const draft = drafts[candidate._id] || buildInitialDraft(candidate);
            const badge = getConfidenceBadge(candidate.confidenceScore);
            const isPending = candidate.status === 'PENDING';
            const isBusy = busyId === candidate._id;
            const missingAmount =
              !draft.amount.trim() || !Number.isFinite(Number(draft.amount)) || Number(draft.amount) < 0;
            const missingDate = !draft.renewalDate.trim();
            const rowErr = rowErrors[candidate._id];

            return (
              <div
                key={candidate._id}
                className="rounded-xl border border-white/10 bg-[#0f1319] p-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex items-start gap-3">
                    {isPending && (
                      <input
                        type="checkbox"
                        checked={selectedIds.includes(candidate._id)}
                        onChange={() => toggleSelect(candidate._id)}
                        className="mt-1 h-4 w-4 accent-emerald-400"
                      />
                    )}
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-white">{candidate.vendorName}</span>
                        <span
                          className={`rounded-full border px-2.5 py-0.5 text-xs font-medium ${badge.className}`}
                        >
                          {badge.label}
                        </span>
                        <span className="rounded-full border border-white/15 px-2 py-0.5 text-[11px] text-gray-300">
                          {candidate.status}
                        </span>
                      </div>
                      <div className="mt-1 text-xs text-gray-400">
                        {candidate.metadata?.originalSender || 'Unknown sender'} ·{' '}
                        {candidate.metadata?.originalSubject || 'No subject'} ·{' '}
                        {candidate.metadata?.emailTimestamp
                          ? new Date(candidate.metadata.emailTimestamp).toLocaleDateString()
                          : 'Unknown date'}
                      </div>
                    </div>
                  </div>

                  {isPending && (
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleApprove(candidate._id)}
                        disabled={isBusy || batchBusy}
                        className="inline-flex items-center gap-1 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-black disabled:opacity-50"
                      >
                        <Check className="h-3.5 w-3.5" />
                        {isBusy ? 'Saving...' : 'Approve'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleReject(candidate._id)}
                        disabled={isBusy || batchBusy}
                        className="inline-flex items-center gap-1 rounded-lg border border-white/20 px-3 py-1.5 text-xs text-gray-200 hover:border-red-400/50 hover:text-red-300 disabled:opacity-50"
                      >
                        <X className="h-3.5 w-3.5" />
                        Reject
                      </button>
                    </div>
                  )}
                </div>

                {Array.isArray(candidate.signals) && candidate.signals.length > 0 && (
                  <div className="mt-3 flex flex-wrap items-center gap-1.5">
                    <Sparkles className="h-3.5 w-3.5 text-emerald-400" />
                    {candidate.signals.map((sig, idx) => (
                      <span
                        key={`${candidate._id}-sig-${idx}`}
                        className="rounded-md border border-white/10 bg-white/5 px-2 py-0.5 text-[11px] text-gray-300"
                      >
                        {sig}
                      </span>
                    ))}
                  </div>
                )}

                {isPending && (
                  <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3 lg:grid-cols-6">
                    <div>
                      <label htmlFor={`${candidate._id}-name`} className="block text-[11px] text-gray-400">
                        Name
                      </label>
                      <input
                        id={`${candidate._id}-name`}
                        name="name"
                        type="text"
                        value={draft.name}
                        onChange={(e) => updateDraft(candidate._id, 'name', e.target.value)}
                        className="mt-1 w-full rounded-lg border border-white/15 bg-[#0b0f14] px-2.5 py-1.5 text-xs text-white"
                      />
                    </div>
                    <div>
                      <label htmlFor={`${candidate._id}-amount`} className="block text-[11px] text-gray-400">
                        Amount {missingAmount && <span className="text-amber-300">*</span>}
                      </label>
                      <input
                        id={`${candidate._id}-amount`}
                        name="amount"
                        type="number"
                        step="0.01"
                        min="0"
                        placeholder="0.00"
                        value={draft.amount}
                        onChange={(e) => updateDraft(candidate._id, 'amount', e.target.value)}
                        className={`mt-1 w-full rounded-lg border bg-[#0b0f14] px-2.5 py-1.5 text-xs text-white ${
                          missingAmount ? 'border-amber-500/60' : 'border-white/15'
                        }`}
                      />
                    </div>
                    <div>
                      <label htmlFor={`${candidate._id}-currency`} className="block text-[11px] text-gray-400">
                        Currency
                      </label>
                      <input
                        id={`${candidate._id}-currency`}
                        name="currency"
                        type="text"
                        maxLength={6}
                        value={draft.currency}
                        onChange={(e) => updateDraft(candidate._id, 'currency', e.target.value)}
                        className="mt-1 w-full rounded-lg border border-white/15 bg-[#0b0f14] px-2.5 py-1.5 text-xs uppercase text-white"
                      />
                    </div>
                    <div>
                      <label htmlFor={`${candidate._id}-cycle`} className="block text-[11px] text-gray-400">
                        Billing Cycle
                      </label>
                      <select
                        id={`${candidate._id}-cycle`}
                        name="billingCycle"
                        value={draft.billingCycle}
                        onChange={(e) => updateDraft(candidate._id, 'billingCycle', e.target.value)}
                        className="mt-1 w-full rounded-lg border border-white/15 bg-[#0b0f14] px-2.5 py-1.5 text-xs text-white"
                      >
                        {BILLING_OPTIONS.map((cycle) => (
                          <option key={cycle} value={cycle}>
                            {cycle}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label htmlFor={`${candidate._id}-category`} className="block text-[11px] text-gray-400">
                        Category
                      </label>
                      <select
                        id={`${candidate._id}-category`}
                        name="category"
                        value={draft.category}
                        onChange={(e) => updateDraft(candidate._id, 'category', e.target.value)}
                        className="mt-1 w-full rounded-lg border border-white/15 bg-[#0b0f14] px-2.5 py-1.5 text-xs text-white"
                      >
                        {CATEGORY_OPTIONS.map((cat) => (
                          <option key={cat} value={cat}>
                            {cat}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label htmlFor={`${candidate._id}-renewal`} className="block text-[11px] text-gray-400">
                        Renewal Date {missingDate && <span className="text-amber-300">*</span>}
                      </label>
                      <input
                        id={`${candidate._id}-renewal`}
                        name="renewalDate"
                        type="date"
                        value={draft.renewalDate}
                        onChange={(e) => updateDraft(candidate._id, 'renewalDate', e.target.value)}
                        className={`mt-1 w-full rounded-lg border bg-[#0b0f14] px-2.5 py-1.5 text-xs text-white ${
                          missingDate ? 'border-amber-500/60' : 'border-white/15'
                        }`}
                      />
                    </div>
                  </div>
                )}

                {isPending && (missingAmount || missingDate) && !rowErr && (
                  <p className="mt-2 text-xs text-amber-300">
                    Confirm the missing amount or renewal date above before approving.
                  </p>
                )}

                {rowErr && <p className="mt-2 text-xs text-red-300">{rowErr}</p>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
