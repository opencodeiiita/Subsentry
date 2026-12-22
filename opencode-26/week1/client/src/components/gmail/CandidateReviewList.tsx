'use client';

import { useCallback, useEffect, useId, useState } from 'react';
import { Check, CheckCircle2, AlertTriangle, RefreshCw, Sparkles, X } from 'lucide-react';

export type CandidateStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'MERGED';

export type SubscriptionCandidate = {
  _id: string;
  messageId: string;
  vendorName: string;
  rawVendor?: string;
  vendorIcon?: string;
  confidenceScore: number;
  status: CandidateStatus;
  signals?: string[];
  extractedData?: {
    amount?: number | null;
    currency?: string | null;
    billingCycle?: string | null;
    renewalDate?: string | null;
  };
  metadata?: {
    originalSubject?: string;
    originalSender?: string;
    emailTimestamp?: string;
  };
  createdAt?: string;
};

type CandidateDraft = {
  name: string;
  amount: string;
  currency: string;
  billingCycle: string;
  category: string;
  renewalDate: string;
};

type FieldErrors = {
  name?: string;
  amount?: string;
  renewalDate?: string;
};

type CandidateReviewListProps = {
  apiBaseUrl: string;
  getToken?: (() => Promise<string | null>) | undefined;
  refreshKey: number;
  onCandidateMutated?: () => void;
};

const BILLING_CYCLES = ['monthly', 'yearly', 'weekly', 'custom'] as const;
const CATEGORIES = [
  'entertainment',
  'music',
  'education',
  'productivity',
  'finance',
  'health',
  'other',
] as const;
const STATUS_TABS: CandidateStatus[] = ['PENDING', 'APPROVED', 'MERGED', 'REJECTED'];

function toDateInputValue(rawDate?: string | null): string {
  if (!rawDate) return '';
  const parsed = new Date(rawDate);
  if (Number.isNaN(parsed.getTime())) return '';
  return parsed.toISOString().slice(0, 10);
}

function createInitialDraft(candidate: SubscriptionCandidate): CandidateDraft {
  const data = candidate.extractedData ?? {};
  return {
    name: candidate.vendorName || '',
    amount:
      data.amount !== null && data.amount !== undefined && !Number.isNaN(data.amount)
        ? String(data.amount)
        : '',
    currency: (data.currency || 'USD').toUpperCase(),
    billingCycle: data.billingCycle || 'monthly',
    category: 'other',
    renewalDate: toDateInputValue(data.renewalDate),
  };
}

function validateDraft(draft: CandidateDraft): FieldErrors {
  const errors: FieldErrors = {};
  if (!draft.name.trim()) {
    errors.name = 'Enter a subscription name.';
  }
  const amountTrimmed = draft.amount.trim();
  const parsedAmount = Number(amountTrimmed);
  if (!amountTrimmed || !Number.isFinite(parsedAmount) || parsedAmount < 0) {
    errors.amount = 'Enter a valid amount (0 or higher).';
  }
  if (!draft.renewalDate.trim()) {
    errors.renewalDate = 'Select a renewal date.';
  }
  return errors;
}

function getConfidenceBadge(score: number) {
  if (score >= 75) {
    return {
      label: `High · ${Math.round(score)}%`,
      className: 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300',
    };
  }
  if (score >= 50) {
    return {
      label: `Medium · ${Math.round(score)}%`,
      className: 'border-amber-500/30 bg-amber-500/15 text-amber-200',
    };
  }
  return {
    label: `Low · ${Math.round(score)}%`,
    className: 'border-red-500/30 bg-red-500/15 text-red-200',
  };
}

export default function CandidateReviewList({
  apiBaseUrl,
  getToken,
  refreshKey,
  onCandidateMutated,
}: CandidateReviewListProps) {
  const baseId = useId();
  const [statusFilter, setStatusFilter] = useState<CandidateStatus>('PENDING');
  const [candidates, setCandidates] = useState<SubscriptionCandidate[]>([]);
  const [drafts, setDrafts] = useState<Record<string, CandidateDraft>>({});
  const [touchedFields, setTouchedFields] = useState<Record<string, Record<string, boolean>>>({});
  const [submittedIds, setSubmittedIds] = useState<Record<string, boolean>>({});
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);

  const loadCandidates = useCallback(async () => {
    setLoading(true);
    try {
      const token = await getToken?.();
      if (!token) {
        setCandidates([]);
        return;
      }

      const res = await fetch(`${apiBaseUrl}/api/gmail/candidates?status=${statusFilter}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || 'Failed to load candidates');
      }

      const list: SubscriptionCandidate[] = Array.isArray(data.candidates) ? data.candidates : [];
      setCandidates(list);
      setDrafts((prev) => {
        const next: Record<string, CandidateDraft> = {};
        for (const item of list) {
          next[item._id] = prev[item._id] ?? createInitialDraft(item);
        }
        return next;
      });
      setSelectedIds([]);
    } catch (err) {
      setNotice({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Failed to load candidates',
      });
    } finally {
      setLoading(false);
    }
  }, [apiBaseUrl, getToken, statusFilter]);

  useEffect(() => {
    void loadCandidates();
  }, [loadCandidates, refreshKey]);

  const updateDraftField = (
    candidateId: string,
    field: keyof CandidateDraft,
    value: string
  ) => {
    setDrafts((prev) => {
      const current = prev[candidateId] ?? {
        name: '',
        amount: '',
        currency: 'USD',
        billingCycle: 'monthly',
        category: 'other',
        renewalDate: '',
      };
      return {
        ...prev,
        [candidateId]: {
          ...current,
          [field]: value,
        },
      };
    });
  };

  const markFieldTouched = (candidateId: string, field: keyof FieldErrors) => {
    setTouchedFields((prev) => ({
      ...prev,
      [candidateId]: {
        ...prev[candidateId],
        [field]: true,
      },
    }));
  };

  const handleApprove = async (candidate: SubscriptionCandidate) => {
    const draft = drafts[candidate._id] ?? createInitialDraft(candidate);
    setSubmittedIds((prev) => ({ ...prev, [candidate._id]: true }));
    const errors = validateDraft(draft);

    if (errors.name || errors.amount || errors.renewalDate) {
      const firstInvalidField = errors.name
        ? 'name'
        : errors.amount
          ? 'amount'
          : 'renewalDate';
      document.getElementById(`${baseId}-${candidate._id}-${firstInvalidField}`)?.focus();
      setNotice({
        tone: 'error',
        text: `Please confirm ${candidate.vendorName}'s required fields before approving.`,
      });
      return;
    }

    setBusyId(candidate._id);
    setNotice(null);
    try {
      const token = await getToken?.();
      if (!token) throw new Error('Sign in to approve candidates.');

      const res = await fetch(`${apiBaseUrl}/api/gmail/candidates/${candidate._id}/approve`, {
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

      setNotice({
        tone: 'success',
        text: data.merged
          ? `${draft.name} matched an existing subscription and was marked MERGED.`
          : `${draft.name} was approved and added to your active subscriptions.`,
      });
      await loadCandidates();
      onCandidateMutated?.();
    } catch (err) {
      setNotice({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Failed to approve candidate',
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleReject = async (candidate: SubscriptionCandidate) => {
    setBusyId(candidate._id);
    setNotice(null);
    try {
      const token = await getToken?.();
      if (!token) throw new Error('Sign in to reject candidates.');

      const res = await fetch(`${apiBaseUrl}/api/gmail/candidates/${candidate._id}/reject`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || 'Failed to reject candidate');
      }

      setNotice({
        tone: 'success',
        text: `${candidate.vendorName} was rejected and will not reappear on future scans.`,
      });
      await loadCandidates();
      onCandidateMutated?.();
    } catch (err) {
      setNotice({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Failed to reject candidate',
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleBatchApprove = async () => {
    if (selectedIds.length === 0) return;

    const overridesById: Record<string, Record<string, unknown>> = {};
    const invalidIds: string[] = [];

    for (const id of selectedIds) {
      const candidate = candidates.find((c) => c._id === id);
      if (!candidate) continue;
      const draft = drafts[id] ?? createInitialDraft(candidate);
      const errors = validateDraft(draft);
      if (errors.name || errors.amount || errors.renewalDate) {
        invalidIds.push(id);
        setSubmittedIds((prev) => ({ ...prev, [id]: true }));
      } else {
        overridesById[id] = {
          name: draft.name.trim(),
          amount: Number(draft.amount),
          currency: draft.currency.trim().toUpperCase() || 'USD',
          billingCycle: draft.billingCycle,
          category: draft.category,
          renewalDate: draft.renewalDate,
        };
      }
    }

    if (invalidIds.length > 0) {
      setNotice({
        tone: 'error',
        text: 'One or more selected candidates are missing an amount or renewal date. Please fill them in first.',
      });
      return;
    }

    setBatchBusy(true);
    setNotice(null);
    try {
      const token = await getToken?.();
      if (!token) throw new Error('Sign in to batch approve candidates.');

      const res = await fetch(`${apiBaseUrl}/api/gmail/candidates/batch-approve`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ candidateIds: selectedIds, overridesById }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || 'Batch approval failed');
      }

      const approvedCount = Array.isArray(data.approved) ? data.approved.length : 0;
      const mergedCount = Array.isArray(data.merged) ? data.merged.length : 0;
      const failedCount = Array.isArray(data.failed) ? data.failed.length : 0;

      setNotice({
        tone: failedCount > 0 && approvedCount === 0 && mergedCount === 0 ? 'error' : 'success',
        text: `Batch complete: ${approvedCount} approved, ${mergedCount} merged, ${failedCount} failed.`,
      });
      await loadCandidates();
      onCandidateMutated?.();
    } catch (err) {
      setNotice({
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

  const selectAllPending = () => {
    setSelectedIds(candidates.map((c) => c._id));
  };

  return (
    <div className="rounded-2xl border border-white/10 bg-[#0b0f14] p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-white">Candidate Review Queue</h2>
          <p className="text-sm text-gray-400 mt-1">
            Review parsed Gmail candidates, confirm missing details, and approve only what should become an active subscription.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {statusFilter === 'PENDING' && candidates.length > 0 && (
            <>
              <button
                type="button"
                onClick={selectAllPending}
                className="px-3 py-1.5 rounded-lg border border-white/20 text-white text-xs hover:border-white/40"
              >
                Select All
              </button>
              <button
                type="button"
                onClick={() => setSelectedIds([])}
                disabled={selectedIds.length === 0}
                className="px-3 py-1.5 rounded-lg border border-white/20 text-white text-xs disabled:opacity-40"
              >
                Clear
              </button>
              <button
                type="button"
                onClick={() => void handleBatchApprove()}
                disabled={selectedIds.length === 0 || batchBusy}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-500 text-black text-xs font-semibold disabled:opacity-50"
              >
                <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                {batchBusy ? 'Approving...' : `Approve Selected (${selectedIds.length})`}
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => void loadCandidates()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-white/20 text-white text-xs disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            Refresh
          </button>
        </div>
      </div>

      <div className="mt-4 flex flex-wrap gap-2" role="tablist" aria-label="Candidate status filter">
        {STATUS_TABS.map((tab) => {
          const active = statusFilter === tab;
          return (
            <button
              key={tab}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setStatusFilter(tab)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                active
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200'
                  : 'border-white/10 bg-[#0f1319] text-gray-400 hover:text-white'
              }`}
            >
              {tab}
            </button>
          );
        })}
      </div>

      {notice && (
        <div
          role="status"
          aria-live="polite"
          className={`mt-4 rounded-xl border px-4 py-3 text-sm ${
            notice.tone === 'success'
              ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-200'
              : 'border-red-500/25 bg-red-500/10 text-red-200'
          }`}
        >
          {notice.text}
        </div>
      )}

      {loading ? (
        <div className="mt-4 text-sm text-gray-400">Loading candidates...</div>
      ) : candidates.length === 0 ? (
        <div className="mt-4 rounded-xl border border-white/10 bg-[#0f1319] px-4 py-6 text-sm text-gray-400">
          No {statusFilter.toLowerCase()} candidates right now.
        </div>
      ) : (
        <div className="mt-4 space-y-4">
          {candidates.map((candidate) => {
            const draft = drafts[candidate._id] ?? createInitialDraft(candidate);
            const badge = getConfidenceBadge(candidate.confidenceScore);
            const allErrors = validateDraft(draft);
            const isSubmitted = Boolean(submittedIds[candidate._id]);
            const touched = touchedFields[candidate._id] ?? {};
            const nameError = (isSubmitted || touched.name) ? allErrors.name : undefined;
            const amountError = (isSubmitted || touched.amount) ? allErrors.amount : undefined;
            const dateError =
              (isSubmitted || touched.renewalDate) ? allErrors.renewalDate : undefined;
            const needsInput =
              candidate.status === 'PENDING' &&
              (!draft.amount.trim() || !draft.renewalDate.trim());
            const isRowBusy = busyId === candidate._id || batchBusy;
            const isSelected = selectedIds.includes(candidate._id);
            const isEditable = candidate.status === 'PENDING';

            const nameId = `${baseId}-${candidate._id}-name`;
            const amountId = `${baseId}-${candidate._id}-amount`;
            const currencyId = `${baseId}-${candidate._id}-currency`;
            const cycleId = `${baseId}-${candidate._id}-billingCycle`;
            const categoryId = `${baseId}-${candidate._id}-category`;
            const dateId = `${baseId}-${candidate._id}-renewalDate`;

            return (
              <form
                key={candidate._id}
                noValidate
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleApprove(candidate);
                }}
                className="rounded-xl border border-white/10 bg-[#0f1319] p-4 space-y-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex items-start gap-3 min-w-0">
                    {isEditable && (
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={() => toggleSelect(candidate._id)}
                        aria-label={`Select ${candidate.vendorName}`}
                        className="mt-1 h-4 w-4 accent-emerald-400"
                      />
                    )}
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-white">
                          {candidate.vendorName}
                        </span>
                        <span
                          className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${badge.className}`}
                        >
                          {badge.label}
                        </span>
                        <span className="rounded-full border border-white/15 bg-white/5 px-2 py-0.5 text-xs text-gray-300">
                          {candidate.status}
                        </span>
                      </div>

                      <div className="mt-1 text-xs text-gray-400">
                        {candidate.metadata?.originalSubject || 'No subject'} ·{' '}
                        {candidate.metadata?.originalSender || candidate.rawVendor || 'Unknown sender'}
                        {candidate.metadata?.emailTimestamp
                          ? ` · ${new Date(candidate.metadata.emailTimestamp).toLocaleDateString()}`
                          : ''}
                      </div>
                    </div>
                  </div>

                  {isEditable && (
                    <div className="flex items-center gap-2">
                      <button
                        type="submit"
                        disabled={isRowBusy}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-500 text-black text-xs font-semibold disabled:opacity-50"
                      >
                        <Check className="h-3.5 w-3.5" aria-hidden="true" />
                        {busyId === candidate._id ? 'Saving...' : 'Approve'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleReject(candidate)}
                        disabled={isRowBusy}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-red-500/30 bg-red-500/10 text-red-200 text-xs font-medium disabled:opacity-50"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                        Reject
                      </button>
                    </div>
                  )}
                </div>

                {candidate.signals && candidate.signals.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Sparkles className="h-3.5 w-3.5 text-amber-300 mr-1" aria-hidden="true" />
                    {candidate.signals.map((signal, idx) => (
                      <span
                        key={`${candidate._id}-signal-${idx}`}
                        className="rounded-md border border-white/10 bg-white/5 px-2 py-0.5 text-xs text-gray-300"
                      >
                        {signal}
                      </span>
                    ))}
                  </div>
                )}

                {needsInput && (
                  <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                    <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>
                      Missing extracted amount or renewal date — please fill or confirm before approving.
                    </span>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                  <div>
                    <label htmlFor={nameId} className="block text-xs text-gray-400 mb-1">
                      Name *
                    </label>
                    <input
                      id={nameId}
                      name="name"
                      type="text"
                      required
                      disabled={!isEditable}
                      value={draft.name}
                      onChange={(e) => updateDraftField(candidate._id, 'name', e.target.value)}
                      onBlur={() => markFieldTouched(candidate._id, 'name')}
                      aria-invalid={nameError ? 'true' : 'false'}
                      aria-describedby={nameError ? `${nameId}-error` : undefined}
                      className="w-full rounded-lg border border-white/15 bg-[#0b0f14] px-3 py-2 text-sm text-white disabled:opacity-60"
                    />
                    {nameError && (
                      <p id={`${nameId}-error`} className="mt-1 text-xs text-red-300">
                        {nameError}
                      </p>
                    )}
                  </div>

                  <div>
                    <label htmlFor={amountId} className="block text-xs text-gray-400 mb-1">
                      Amount *
                    </label>
                    <input
                      id={amountId}
                      name="amount"
                      type="number"
                      step="0.01"
                      min="0"
                      required
                      disabled={!isEditable}
                      value={draft.amount}
                      onChange={(e) => updateDraftField(candidate._id, 'amount', e.target.value)}
                      onBlur={() => markFieldTouched(candidate._id, 'amount')}
                      aria-invalid={amountError ? 'true' : 'false'}
                      aria-describedby={amountError ? `${amountId}-error` : undefined}
                      placeholder="e.g. 9.99"
                      className="w-full rounded-lg border border-white/15 bg-[#0b0f14] px-3 py-2 text-sm text-white disabled:opacity-60"
                    />
                    {amountError && (
                      <p id={`${amountId}-error`} className="mt-1 text-xs text-red-300">
                        {amountError}
                      </p>
                    )}
                  </div>

                  <div>
                    <label htmlFor={currencyId} className="block text-xs text-gray-400 mb-1">
                      Currency
                    </label>
                    <input
                      id={currencyId}
                      name="currency"
                      type="text"
                      maxLength={3}
                      disabled={!isEditable}
                      value={draft.currency}
                      onChange={(e) =>
                        updateDraftField(candidate._id, 'currency', e.target.value.toUpperCase())
                      }
                      className="w-full rounded-lg border border-white/15 bg-[#0b0f14] px-3 py-2 text-sm text-white uppercase disabled:opacity-60"
                    />
                  </div>

                  <div>
                    <label htmlFor={cycleId} className="block text-xs text-gray-400 mb-1">
                      Billing Cycle
                    </label>
                    <select
                      id={cycleId}
                      name="billingCycle"
                      disabled={!isEditable}
                      value={draft.billingCycle}
                      onChange={(e) =>
                        updateDraftField(candidate._id, 'billingCycle', e.target.value)
                      }
                      className="w-full rounded-lg border border-white/15 bg-[#0b0f14] px-3 py-2 text-sm text-white disabled:opacity-60"
                    >
                      {BILLING_CYCLES.map((cycle) => (
                        <option key={cycle} value={cycle}>
                          {cycle}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label htmlFor={categoryId} className="block text-xs text-gray-400 mb-1">
                      Category
                    </label>
                    <select
                      id={categoryId}
                      name="category"
                      disabled={!isEditable}
                      value={draft.category}
                      onChange={(e) => updateDraftField(candidate._id, 'category', e.target.value)}
                      className="w-full rounded-lg border border-white/15 bg-[#0b0f14] px-3 py-2 text-sm text-white disabled:opacity-60"
                    >
                      {CATEGORIES.map((category) => (
                        <option key={category} value={category}>
                          {category}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label htmlFor={dateId} className="block text-xs text-gray-400 mb-1">
                      Renewal Date *
                    </label>
                    <input
                      id={dateId}
                      name="renewalDate"
                      type="date"
                      required
                      disabled={!isEditable}
                      value={draft.renewalDate}
                      onChange={(e) =>
                        updateDraftField(candidate._id, 'renewalDate', e.target.value)
                      }
                      onBlur={() => markFieldTouched(candidate._id, 'renewalDate')}
                      aria-invalid={dateError ? 'true' : 'false'}
                      aria-describedby={dateError ? `${dateId}-error` : undefined}
                      className="w-full rounded-lg border border-white/15 bg-[#0b0f14] px-3 py-2 text-sm text-white disabled:opacity-60"
                    />
                    {dateError && (
                      <p id={`${dateId}-error`} className="mt-1 text-xs text-red-300">
                        {dateError}
                      </p>
                    )}
                  </div>
                </div>
              </form>
            );
          })}
        </div>
      )}
    </div>
  );
}
