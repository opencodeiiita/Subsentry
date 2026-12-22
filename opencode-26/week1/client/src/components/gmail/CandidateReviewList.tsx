'use client';

import { useAuth } from '@clerk/nextjs';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertCircle, Check, Inbox, LoaderCircle, RefreshCw, X } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import {
  approveCandidate,
  batchApproveCandidates,
  getCandidates,
  rejectCandidate,
  type CandidateApprovalOverrides,
  type CandidateBatchOutcome,
  type CandidateApiError,
  type CandidateStatus,
  type SubscriptionCandidate,
} from '@/lib/api';

const statuses: CandidateStatus[] = ['PENDING', 'PROCESSING', 'APPROVED', 'REJECTED', 'MERGED'];
const reviewableStatuses = new Set<CandidateStatus>(['PENDING', 'PROCESSING']);
const batchLimit = 100;

type EditableField = 'name' | 'amount' | 'currency' | 'billingCycle' | 'category' | 'renewalDate';
type CandidateDraft = Partial<Record<EditableField, string>>;
type CandidateAction = 'approve' | 'reject';

const statusVariant = {
  PENDING: 'warning',
  PROCESSING: 'info',
  APPROVED: 'success',
  REJECTED: 'destructive',
  MERGED: 'secondary',
} as const;

const statusDescription: Record<CandidateStatus, string> = {
  PENDING: 'Needs review',
  PROCESSING: 'Approval started; you can resume it',
  APPROVED: 'Added to your subscriptions',
  REJECTED: 'Dismissed',
  MERGED: 'Matched an existing subscription',
};

const billingCycles = ['monthly', 'yearly', 'weekly', 'custom'] as const;
const categories = ['entertainment', 'music', 'education', 'productivity', 'finance', 'health', 'other'] as const;

function dateInputValue(value?: string): string {
  if (!value) return '';
  const datePart = /^(\d{4}-\d{2}-\d{2})(?:$|T|\s)/.exec(value)?.[1];
  if (!datePart) return '';
  const date = new Date(`${datePart}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== datePart ? '' : datePart;
}

function toOverrides(draft: CandidateDraft): CandidateApprovalOverrides {
  const overrides: CandidateApprovalOverrides = {};
  if (draft.name !== undefined) overrides.name = draft.name;
  if (draft.currency !== undefined) overrides.currency = draft.currency;
  if (draft.billingCycle !== undefined) {
    overrides.billingCycle = draft.billingCycle as CandidateApprovalOverrides['billingCycle'];
  }
  if (draft.category !== undefined) {
    overrides.category = draft.category as CandidateApprovalOverrides['category'];
  }
  if (draft.renewalDate !== undefined) overrides.renewalDate = draft.renewalDate;
  if (draft.amount !== undefined) {
    const amount = Number(draft.amount);
    if (!draft.amount.trim() || !Number.isFinite(amount) || amount < 0) {
      throw new Error('Enter a valid, non-negative amount before approving.');
    }
    overrides.amount = amount;
  }
  return overrides;
}

function outcomeStatus(outcome: CandidateBatchOutcome): CandidateStatus | undefined {
  if (outcome.outcome === 'MERGED') return 'MERGED';
  if (outcome.outcome === 'APPROVED') return 'APPROVED';
  return undefined;
}

function validateCandidate(candidate: SubscriptionCandidate, draft: CandidateDraft): string | null {
  const name = (draft.name ?? candidate.vendorName).trim();
  const amountText = draft.amount ?? candidate.extractedData?.amount?.toString() ?? '';
  const currency = (draft.currency ?? candidate.extractedData?.currency ?? '').trim();
  const billingCycle = draft.billingCycle ?? candidate.extractedData?.billingCycle ?? '';
  const renewalDate = draft.renewalDate ?? dateInputValue(candidate.extractedData?.renewalDate);

  if (!name) return 'Name is required.';
  if (name.length > 120) return 'Name must be 120 characters or fewer.';
  if (!amountText.trim()) return 'Amount is required.';
  const amount = Number(amountText);
  if (!Number.isFinite(amount) || amount < 0 || amount > 1_000_000) {
    return 'Amount must be between 0 and 1,000,000.';
  }
  if (!/^[A-Za-z]{3}$/.test(currency)) return 'Currency must be a three-letter code, such as USD.';
  if (!billingCycles.includes(billingCycle as (typeof billingCycles)[number])) {
    return 'Choose a valid billing cycle.';
  }
  if (!renewalDate || !dateInputValue(renewalDate)) return 'A valid renewal date is required.';
  return null;
}

function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return 'The request failed.';
  const fields = (error as CandidateApiError).fields ?? [];
  return fields.length
    ? `${error.message}: ${fields.map(({ field, message }) => `${field}: ${message}`).join(' ' )}`
    : error.message;
}

export default function CandidateReviewList() {
  const { getToken } = useAuth();
  const [statusFilter, setStatusFilter] = useState<CandidateStatus>('PENDING');
  const [candidates, setCandidates] = useState<SubscriptionCandidate[]>([]);
  const [drafts, setDrafts] = useState<Record<string, CandidateDraft>>({});
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [actionById, setActionById] = useState<Record<string, CandidateAction | undefined>>({});
  const [actionErrors, setActionErrors] = useState<Record<string, string | undefined>>({});
  const [loading, setLoading] = useState(true);
  const [batchLoading, setBatchLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'success' | 'error' | 'info'; message: string } | null>(null);
  const activeLoadRef = useRef<AbortController | null>(null);
  const actionLockRef = useRef(false);

  const loadCandidates = useCallback(async (signal: AbortSignal) => {
    setLoading(true);
    setLoadError(null);
    try {
      const token = await getToken();
      if (signal.aborted) return;
      if (!token) throw new Error('Sign in to review Gmail candidates.');

      const response = await getCandidates(token, statusFilter, signal);
      if (!signal.aborted) setCandidates(response.candidates);
    } catch (error) {
      if (!signal.aborted) {
        setLoadError(error instanceof Error ? error.message : 'Failed to load candidates.');
      }
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [getToken, statusFilter]);

  const refreshCandidates = useCallback(() => {
    activeLoadRef.current?.abort();
    const controller = new AbortController();
    activeLoadRef.current = controller;
    void loadCandidates(controller.signal).finally(() => {
      if (activeLoadRef.current === controller) activeLoadRef.current = null;
    });
  }, [loadCandidates]);

  useEffect(() => {
    setSelectedIds([]);
    setFeedback(null);
    refreshCandidates();
    return () => activeLoadRef.current?.abort();
  }, [refreshCandidates]);

  const reviewableCandidates = useMemo(
    () => candidates.filter((candidate) => reviewableStatuses.has(candidate.status)),
    [candidates]
  );

  const setDraftValue = (candidateId: string, field: EditableField, value: string) => {
    setDrafts((current) => ({
      ...current,
      [candidateId]: { ...current[candidateId], [field]: value },
    }));
    setActionErrors((current) => ({ ...current, [candidateId]: undefined }));
  };

  const setCandidateStatus = (candidateId: string, status: CandidateStatus) => {
    setCandidates((current) => current.map((candidate) =>
      candidate._id === candidateId ? { ...candidate, status } : candidate
    ));
    setSelectedIds((current) => current.filter((id) => id !== candidateId));
    setDrafts((current) => {
      const next = { ...current };
      delete next[candidateId];
      return next;
    });
  };

  const handleApprove = async (candidate: SubscriptionCandidate) => {
    if (actionLockRef.current) return;
    actionLockRef.current = true;
    setActionErrors((current) => ({ ...current, [candidate._id]: undefined }));
    setActionById((current) => ({ ...current, [candidate._id]: 'approve' }));
    try {
      const token = await getToken();
      if (!token) throw new Error('Sign in to approve this candidate.');
      const draft = drafts[candidate._id] ?? {};
      const validationError = validateCandidate(candidate, draft);
      if (validationError) throw new Error(validationError);
      const response = await approveCandidate(token, candidate._id, toOverrides(draft));
      setCandidateStatus(candidate._id, response.outcome);
      setFeedback({
        tone: 'success',
        message: response.outcome === 'MERGED'
          ? `${candidate.vendorName} matched an existing subscription.`
          : `${candidate.vendorName} was approved.`,
      });
    } catch (error) {
      setActionErrors((current) => ({
        ...current,
        [candidate._id]: errorMessage(error),
      }));
    } finally {
      setActionById((current) => ({ ...current, [candidate._id]: undefined }));
      actionLockRef.current = false;
    }
  };

  const handleReject = async (candidate: SubscriptionCandidate) => {
    if (candidate.status !== 'PENDING' || actionLockRef.current) return;
    actionLockRef.current = true;
    setActionErrors((current) => ({ ...current, [candidate._id]: undefined }));
    setActionById((current) => ({ ...current, [candidate._id]: 'reject' }));
    try {
      const token = await getToken();
      if (!token) throw new Error('Sign in to reject this candidate.');
      const response = await rejectCandidate(token, candidate._id);
      setCandidateStatus(candidate._id, response.candidate.status);
      setFeedback({ tone: 'success', message: `${candidate.vendorName} was rejected.` });
    } catch (error) {
      setActionErrors((current) => ({
        ...current,
        [candidate._id]: errorMessage(error),
      }));
    } finally {
      setActionById((current) => ({ ...current, [candidate._id]: undefined }));
      actionLockRef.current = false;
    }
  };

  const toggleSelection = (candidateId: string) => {
    setSelectedIds((current) => {
      if (current.includes(candidateId)) return current.filter((id) => id !== candidateId);
      if (current.length >= batchLimit) {
        setFeedback({ tone: 'info', message: `You can select up to ${batchLimit} candidates at once.` });
        return current;
      }
      return [...current, candidateId];
    });
  };

  const selectAllReviewable = () => {
    const ids = reviewableCandidates.slice(0, batchLimit).map((candidate) => candidate._id);
    setSelectedIds(ids);
    setFeedback(reviewableCandidates.length > batchLimit
      ? { tone: 'info', message: `Selected the first ${batchLimit} candidates. Approve them before selecting more.` }
      : null);
  };

  const handleBatchApprove = async () => {
    if (!selectedIds.length || actionLockRef.current) return;
    actionLockRef.current = true;
    setBatchLoading(true);
    setFeedback(null);
    setActionErrors({});
    try {
      const token = await getToken();
      if (!token) throw new Error('Sign in to approve candidates.');

      const overrides: Record<string, CandidateApprovalOverrides> = {};
      const approvableIds: string[] = [];
      const nextErrors: Record<string, string | undefined> = {};
      for (const candidateId of selectedIds) {
        const candidate = candidates.find((item) => item._id === candidateId);
        if (!candidate) continue;
        const draft = drafts[candidateId];
        const validationError = validateCandidate(candidate, draft ?? {});
        if (validationError) {
          nextErrors[candidateId] = validationError;
          continue;
        }
        approvableIds.push(candidateId);
        if (draft && Object.keys(draft).length > 0) overrides[candidateId] = toOverrides(draft);
      }

      if (!approvableIds.length) {
        setActionErrors(nextErrors);
        setFeedback({ tone: 'error', message: 'No selected candidates are ready to approve. Fix the errors shown below.' });
        return;
      }

      const response = await batchApproveCandidates(token, approvableIds, overrides);
      const completedIds: string[] = [];
      let succeeded = 0;

      for (const outcome of response.outcomes) {
        if (!outcome.success) {
          nextErrors[outcome.candidateId] = [
            outcome.error || 'Approval failed.',
            ...(outcome.fields ?? []).map(({ field, message }) => `${field}: ${message}`),
          ].join(' ');
          continue;
        }

        const status = outcomeStatus(outcome);
        if (status) {
          setCandidateStatus(outcome.candidateId, status);
          completedIds.push(outcome.candidateId);
          succeeded += 1;
        } else {
          nextErrors[outcome.candidateId] = 'The server returned an unrecognized approval result. Try again.';
        }
      }

      for (const candidateId of approvableIds) {
        if (!response.outcomes.some((outcome) => outcome.candidateId === candidateId)) {
          nextErrors[candidateId] = 'The server did not return a result for this candidate. Try again.';
        }
      }

      setActionErrors(nextErrors);
      setSelectedIds((current) => current.filter((id) => !completedIds.includes(id)));
      const failed = Object.keys(nextErrors).length;
      setFeedback({
        tone: failed === 0 ? 'success' : succeeded === 0 ? 'error' : 'info',
        message: failed === 0
          ? `${succeeded} candidate${succeeded === 1 ? '' : 's'} approved or merged.`
          : `${succeeded} succeeded; ${failed} need attention. Review the messages on the affected candidates.`,
      });
    } catch (error) {
      setFeedback({
        tone: 'error',
        message: errorMessage(error),
      });
    } finally {
      setBatchLoading(false);
      actionLockRef.current = false;
    }
  };

  const feedbackClass = feedback?.tone === 'success'
    ? 'border-emerald-500/20 bg-emerald-500/10 text-emerald-200'
    : feedback?.tone === 'info'
      ? 'border-blue-500/20 bg-blue-500/10 text-blue-200'
      : 'border-red-500/20 bg-red-500/10 text-red-200';

  return (
    <section aria-labelledby="candidate-review-title" className="space-y-4">
      <div>
        <h2 id="candidate-review-title" className="text-lg font-semibold text-white">Review subscription candidates</h2>
        <p className="mt-1 text-sm text-gray-400">
          Check extracted billing details before adding a subscription to your account.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filter candidates by status">
        {statuses.map((status) => (
          <Button
            key={status}
            type="button"
            size="sm"
            variant={statusFilter === status ? 'default' : 'outline'}
            aria-pressed={statusFilter === status}
            onClick={() => setStatusFilter(status)}
          >
            {status.charAt(0) + status.slice(1).toLowerCase()}
          </Button>
        ))}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="ml-auto"
          disabled={loading || batchLoading}
          onClick={refreshCandidates}
        >
          <RefreshCw className="mr-2 h-4 w-4" aria-hidden="true" />
          Refresh
        </Button>
      </div>

      {feedback && (
        <div role={feedback.tone === 'error' ? 'alert' : 'status'} className={`rounded-xl border px-4 py-3 text-sm ${feedbackClass}`}>
          {feedback.message}
        </div>
      )}

      {reviewableCandidates.length > 0 && !loading && !loadError && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-white/10 bg-[#0b0f14] p-3">
          <span className="text-sm text-gray-300">{selectedIds.length} selected (maximum {batchLimit})</span>
          <Button type="button" size="sm" variant="outline" onClick={selectAllReviewable} disabled={batchLoading}>
            Select all reviewable
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={handleBatchApprove}
            disabled={!selectedIds.length || batchLoading || Object.values(actionById).some(Boolean)}
          >
            {batchLoading ? <LoaderCircle className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" /> : null}
            Approve selected
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setSelectedIds([])} disabled={!selectedIds.length || batchLoading}>
            Clear selection
          </Button>
        </div>
      )}

      {loadError && (
        <div role="alert" className="rounded-xl border border-red-500/20 bg-red-500/10 px-4 py-3 text-sm text-red-200">
          <div className="flex items-center gap-2"><AlertCircle className="h-4 w-4" aria-hidden="true" />{loadError}</div>
          <Button type="button" size="sm" variant="outline" className="mt-3" onClick={refreshCandidates}>Try again</Button>
        </div>
      )}

      {loading ? (
        <div className="grid gap-4" aria-label="Loading candidates">
          {[0, 1, 2].map((item) => (
            <Card key={item} className="space-y-4 border-white/10 bg-[#0b0f14] p-5">
              <Skeleton className="h-5 w-1/3" />
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-20 w-full" />
            </Card>
          ))}
        </div>
      ) : !loadError && candidates.length === 0 ? (
        <EmptyState
          icon={Inbox}
          title={`No ${statusFilter.toLowerCase()} candidates`}
          description={statusFilter === 'PENDING'
            ? 'New Gmail subscription candidates will appear here after you save them from Settings.'
            : 'There are no candidates with this status yet.'}
        />
      ) : !loadError ? (
        <div className="grid gap-4">
          {candidates.map((candidate) => {
            const draft = drafts[candidate._id] ?? {};
            const action = actionById[candidate._id];
            const isReviewable = reviewableStatuses.has(candidate.status);
            const amountValue = draft.amount ?? candidate.extractedData?.amount?.toString() ?? '';
            const currencyValue = draft.currency ?? candidate.extractedData?.currency ?? '';
            const cycleValue = draft.billingCycle ?? candidate.extractedData?.billingCycle ?? '';
            const dateValue = draft.renewalDate ?? dateInputValue(candidate.extractedData?.renewalDate);

            return (
              <Card key={candidate._id} className="border-white/10 bg-[#0b0f14] p-5">
                <CardHeader className="flex-row items-start justify-between gap-4 p-0">
                  <div className="min-w-0">
                    <CardTitle className="truncate">{candidate.vendorName}</CardTitle>
                    {candidate.rawVendor && candidate.rawVendor !== candidate.vendorName && (
                      <CardDescription className="mt-1">Detected as {candidate.rawVendor}</CardDescription>
                    )}
                    <CardDescription className="mt-1">Confidence: {Math.round(candidate.confidenceScore)}%</CardDescription>
                  </div>
                  <Badge variant={statusVariant[candidate.status]}>{candidate.status}</Badge>
                </CardHeader>

                <CardContent className="mt-4 space-y-4 p-0">
                  <p className="text-xs text-gray-500">{statusDescription[candidate.status]}</p>

                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    <Field label="Name" id={`${candidate._id}-name`}>
                      <Input id={`${candidate._id}-name`} value={draft.name ?? candidate.vendorName} disabled={!isReviewable || Boolean(action) || batchLoading} onChange={(event) => setDraftValue(candidate._id, 'name', event.target.value)} />
                    </Field>
                    <Field label="Amount" id={`${candidate._id}-amount`}>
                      <Input id={`${candidate._id}-amount`} type="number" min="0" step="0.01" value={amountValue} placeholder="Not provided" disabled={!isReviewable || Boolean(action) || batchLoading} onChange={(event) => setDraftValue(candidate._id, 'amount', event.target.value)} />
                    </Field>
                    <Field label="Currency" id={`${candidate._id}-currency`}>
                      <Input id={`${candidate._id}-currency`} value={currencyValue} placeholder="USD" maxLength={3} disabled={!isReviewable || Boolean(action) || batchLoading} onChange={(event) => setDraftValue(candidate._id, 'currency', event.target.value.toUpperCase())} />
                    </Field>
                    <Field label="Billing cycle" id={`${candidate._id}-billing-cycle`}>
                      <Select value={cycleValue} disabled={!isReviewable || Boolean(action) || batchLoading} onValueChange={(value) => setDraftValue(candidate._id, 'billingCycle', value)}>
                        <SelectTrigger id={`${candidate._id}-billing-cycle`}><SelectValue placeholder="Not provided" /></SelectTrigger>
                        <SelectContent>{billingCycles.map((cycle) => <SelectItem key={cycle} value={cycle}>{cycle}</SelectItem>)}</SelectContent>
                      </Select>
                    </Field>
                    <Field label="Category" id={`${candidate._id}-category`}>
                      <Select value={draft.category ?? 'other'} disabled={!isReviewable || Boolean(action) || batchLoading} onValueChange={(value) => setDraftValue(candidate._id, 'category', value)}>
                        <SelectTrigger id={`${candidate._id}-category`}><SelectValue /></SelectTrigger>
                        <SelectContent>{categories.map((category) => <SelectItem key={category} value={category}>{category}</SelectItem>)}</SelectContent>
                      </Select>
                    </Field>
                    <Field label="Renewal date" id={`${candidate._id}-renewal-date`}>
                      <Input id={`${candidate._id}-renewal-date`} type="date" value={dateValue} disabled={!isReviewable || Boolean(action) || batchLoading} onChange={(event) => setDraftValue(candidate._id, 'renewalDate', event.target.value)} />
                    </Field>
                  </div>

                  {candidate.extractedData?.transactionType?.length ? (
                    <div className="flex flex-wrap items-center gap-2 text-xs text-gray-400">
                      <span>Transaction type:</span>
                      {candidate.extractedData.transactionType.map((type) => <Badge key={type} variant="outline">{type}</Badge>)}
                    </div>
                  ) : null}

                  <div>
                    <h4 className="mb-2 text-sm font-medium text-gray-300">Why this was detected</h4>
                    {candidate.signals?.length ? (
                      <ul className="space-y-1 text-sm text-gray-400">
                        {candidate.signals.map((signal, index) => <li key={`${candidate._id}-signal-${index}`}>• {signal}</li>)}
                      </ul>
                    ) : (
                      <p className="text-sm text-gray-500">No explainability signals were provided.</p>
                    )}
                  </div>

                  {actionErrors[candidate._id] && (
                    <p role="alert" className="text-sm text-red-300">{actionErrors[candidate._id]}</p>
                  )}

                  {isReviewable && (
                    <div className="flex flex-wrap items-center gap-2 border-t border-white/10 pt-4">
                      <label className="mr-auto flex items-center gap-2 text-sm text-gray-300">
                        <input
                          type="checkbox"
                          checked={selectedIds.includes(candidate._id)}
                          disabled={batchLoading || Boolean(action)}
                          onChange={() => toggleSelection(candidate._id)}
                          className="h-4 w-4 accent-emerald-400"
                          aria-label={`Select ${candidate.vendorName} for batch approval`}
                        />
                        Select for batch approval
                      </label>
                      {candidate.status === 'PENDING' && <Button type="button" size="sm" variant="outline" disabled={Boolean(action) || batchLoading || Object.values(actionById).some(Boolean)} onClick={() => void handleReject(candidate)}>
                        {action === 'reject' ? <LoaderCircle className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" /> : <X className="mr-2 h-4 w-4" aria-hidden="true" />}
                        Reject
                      </Button>}
                      <Button type="button" size="sm" disabled={Boolean(action) || batchLoading || Object.values(actionById).some(Boolean)} onClick={() => void handleApprove(candidate)}>
                        {action === 'approve' ? <LoaderCircle className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" /> : <Check className="mr-2 h-4 w-4" aria-hidden="true" />}
                        {candidate.status === 'PROCESSING' ? 'Resume approval' : 'Approve'}
                      </Button>
                    </div>
                  )}
                </CardContent>
              </Card>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}

function Field({ label, id, children }: { label: string; id: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id} className="text-xs text-gray-400">{label}</Label>
      {children}
    </div>
  );
}
