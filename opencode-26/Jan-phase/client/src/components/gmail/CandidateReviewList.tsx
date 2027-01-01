'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';

type Status = 'PENDING' | 'APPROVED' | 'REJECTED' | 'MERGED';
type Candidate = {
  id: string;
  vendorName: string;
  confidenceScore: number;
  signals: string[];
  status: Status;
  extractedData: {
    amount?: number | null;
    currency?: string | null;
    billingCycle?: string | null;
    renewalDate?: string | null;
  };
  metadata: {
    originalSender?: string;
    originalSubject?: string;
    emailTimestamp?: string;
  };
};
type Fields = {
  name: string;
  amount: string;
  currency: string;
  billingCycle: string;
  category: string;
  renewalDate: string;
};
type Props = {
  apiBase: string;
  getToken: () => Promise<string | null>;
  refreshKey: number;
  onMutatingChange?: (mutating: boolean) => void;
};

const statuses: Status[] = ['PENDING', 'APPROVED', 'REJECTED', 'MERGED'];
const cycles = ['monthly', 'yearly', 'weekly', 'custom'];
const categories = ['entertainment', 'music', 'education', 'productivity', 'finance', 'health', 'other'];
const inputClass = 'w-full rounded-lg border border-white/15 bg-[#10151b] px-3 py-2 text-sm text-white focus:border-emerald-400 focus:outline-none';
const secondaryClass = 'rounded-lg border border-white/15 px-3 py-2 text-sm text-white hover:border-white/40 disabled:opacity-50';
const primaryClass = 'rounded-lg bg-emerald-400 px-3 py-2 text-sm font-semibold text-black hover:bg-emerald-300 disabled:opacity-50';

function CandidateCard({
  candidate, selected, busy, onSelect, onApprove, onReject,
}: {
  candidate: Candidate;
  selected: boolean;
  busy: boolean;
  onSelect: () => void;
  onApprove: (fields: Fields) => void;
  onReject: () => void;
}) {
  const data = candidate.extractedData || {};
  const [fields, setFields] = useState<Fields>({
    name: candidate.vendorName,
    amount: data.amount == null ? '' : String(data.amount),
    currency: data.currency || 'USD',
    billingCycle: data.billingCycle?.toLowerCase() || 'monthly',
    category: 'other',
    renewalDate: data.renewalDate?.slice(0, 10) || '',
  });
  const update = (key: keyof Fields, value: string) => setFields((prev) => ({ ...prev, [key]: value }));
  const pending = candidate.status === 'PENDING';
  const score = Math.max(0, Math.min(100, candidate.confidenceScore || 0));
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onApprove(fields);
  };

  return (
    <article className="rounded-xl border border-white/10 bg-[#11171e] p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          {pending && (
            <input
              type="checkbox"
              aria-label={'Select ' + candidate.vendorName}
              checked={selected}
              onChange={onSelect}
              disabled={busy}
              className="mt-1.5 accent-emerald-400"
            />
          )}
          <div className="min-w-0">
            <h3 className="font-semibold text-white">{candidate.vendorName}</h3>
            <p className="mt-1 break-words text-xs text-gray-400">
              {candidate.metadata?.originalSubject || 'No subject'} · {candidate.metadata?.originalSender || 'Unknown sender'}
            </p>
            {candidate.metadata?.emailTimestamp && (
              <p className="mt-1 text-xs text-gray-500">
                {new Date(candidate.metadata.emailTimestamp).toLocaleDateString()}
              </p>
            )}
          </div>
        </div>
        <span className={'rounded-full px-2.5 py-1 text-xs font-semibold ' +
          (score >= 80 ? 'bg-emerald-400/15 text-emerald-300' : 'bg-amber-400/15 text-amber-300')}>
          {score}% confidence
        </span>
      </div>
      {candidate.signals?.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-2" aria-label="Detection signals">
          {candidate.signals.map((signal, index) => (
            <span key={index} className="rounded-md bg-white/5 px-2 py-1 text-xs text-gray-300">{signal}</span>
          ))}
        </div>
      )}
      {pending ? (
        <form onSubmit={submit} className="mt-4">
          <details open={data.amount == null || !data.renewalDate ? true : undefined}>
            <summary className="cursor-pointer text-sm font-medium text-gray-300">Review subscription details</summary>
            <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <label className="space-y-1 text-xs text-gray-400">Name
                <input className={inputClass} value={fields.name} required maxLength={120}
                  onChange={(event) => update('name', event.target.value)} />
              </label>
              <label className="space-y-1 text-xs text-gray-400">Amount
                <input className={inputClass} type="number" min="0" step="any" required value={fields.amount}
                  onChange={(event) => update('amount', event.target.value)} />
              </label>
              <label className="space-y-1 text-xs text-gray-400">Currency
                <input className={inputClass} value={fields.currency} required minLength={3} maxLength={3}
                  onChange={(event) => update('currency', event.target.value.toUpperCase())} />
              </label>
              <label className="space-y-1 text-xs text-gray-400">Billing cycle
                <select className={inputClass} value={fields.billingCycle}
                  onChange={(event) => update('billingCycle', event.target.value)}>
                  {cycles.map((cycle) => <option key={cycle} value={cycle}>{cycle}</option>)}
                </select>
              </label>
              <label className="space-y-1 text-xs text-gray-400">Category
                <select className={inputClass} value={fields.category}
                  onChange={(event) => update('category', event.target.value)}>
                  {categories.map((category) => <option key={category} value={category}>{category}</option>)}
                </select>
              </label>
              <label className="space-y-1 text-xs text-gray-400">Renewal date
                <input className={inputClass} type="date" required value={fields.renewalDate}
                  onChange={(event) => update('renewalDate', event.target.value)} />
              </label>
            </div>
          </details>
          <div className="mt-4 flex gap-2">
            <button type="submit" disabled={busy} className={primaryClass}>Approve</button>
            <button type="button" disabled={busy} className={secondaryClass} onClick={onReject}>Reject</button>
          </div>
        </form>
      ) : <p className="mt-3 text-sm text-gray-400">{candidate.status}</p>}
    </article>
  );
}

export default function CandidateReviewList({ apiBase, getToken, refreshKey, onMutatingChange }: Props) {
  const [status, setStatus] = useState<Status>('PENDING');
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [version, setVersion] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const mutation = useRef(false);

  const request = useCallback(async (path: string, options: RequestInit = {}) => {
    const token = await getToken();
    if (!token) throw new Error('Sign in to review candidates.');
    const response = await fetch(apiBase + '/api/gmail/candidates' + path, {
      ...options,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    });
    const data = await response.json();
    if (!response.ok) {
      const missing = Array.isArray(data.missingFields) ? ' ' + data.missingFields.join(', ') : '';
      throw new Error((data.error || 'Candidate request failed.') + missing);
    }
    return data;
  }, [apiBase, getToken]);

  useEffect(() => {
    const controller = new AbortController();
    Promise.resolve().then(() => {
      if (controller.signal.aborted) return null;
      setLoading(true);
      setCandidates([]);
      setSelected([]);
      return request('?status=' + status, { signal: controller.signal });
    })
      .then((data) => { if (data && !controller.signal.aborted) setCandidates(data.candidates || []); })
      .catch((error: Error) => { if (!controller.signal.aborted) setNotice(error.message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [request, status, version, refreshKey]);

  const mutate = async (path: string, body: object = {}) => {
    if (mutation.current) return;
    mutation.current = true;
    setBusy(true);
    onMutatingChange?.(true);
    setNotice('');
    try {
      const data = await request(path, { method: 'POST', body: JSON.stringify(body) });
      if (Array.isArray(data.results)) {
        const failed = data.results.filter((result: { error?: string }) => result.error);
        setNotice(failed.length
          ? failed.length + ' candidates need review: ' + failed[0].error
          : 'Candidates approved.');
      } else {
        setNotice(path.endsWith('/reject') ? 'Candidate rejected.' : 'Candidate approved.');
      }
      setVersion((value) => value + 1);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Candidate request failed.');
    } finally {
      mutation.current = false;
      setBusy(false);
      onMutatingChange?.(false);
    }
  };

  return (
    <section className="rounded-2xl border border-white/10 bg-[#0b0f14] p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-white">Gmail candidate review</h2>
          <p className="mt-1 text-sm text-gray-400">Confirm details before creating a subscription.</p>
        </div>
        <button className={secondaryClass} disabled={busy || loading} onClick={() => setVersion((value) => value + 1)}>
          Refresh
        </button>
      </div>
      <div className="mt-4 flex flex-wrap gap-2" aria-label="Candidate status">
        {statuses.map((item) => (
          <button key={item} type="button" aria-pressed={status === item} disabled={busy}
            className={status === item ? primaryClass : secondaryClass}
            onClick={() => { setStatus(item); setNotice(''); }}>
            {item[0] + item.slice(1).toLowerCase()}
          </button>
        ))}
      </div>
      {notice && <p role="status" className="mt-3 text-sm text-amber-200">{notice}</p>}
      {status === 'PENDING' && candidates.length > 0 && (
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <button className={secondaryClass} disabled={busy}
            onClick={() => setSelected(selected.length === candidates.length ? [] : candidates.map((item) => item.id))}>
            {selected.length === candidates.length ? 'Clear selection' : 'Select all'}
          </button>
          <button className={primaryClass} disabled={busy || !selected.length}
            onClick={() => mutate('/batch-approve', { candidateIds: selected })}>
            Approve selected ({selected.length})
          </button>
        </div>
      )}
      <div className="mt-4 grid gap-3">
        {loading ? <p className="text-sm text-gray-400">Loading candidates…</p> :
          candidates.length === 0 ? <p className="text-sm text-gray-400">No {status.toLowerCase()} candidates.</p> :
          candidates.map((candidate) => (
            <CandidateCard key={candidate.id} candidate={candidate} busy={busy}
              selected={selected.includes(candidate.id)}
              onSelect={() => setSelected((prev) => prev.includes(candidate.id)
                ? prev.filter((id) => id !== candidate.id) : [...prev, candidate.id])}
              onApprove={(fields) => mutate('/' + candidate.id + '/approve', fields)}
              onReject={() => mutate('/' + candidate.id + '/reject')}
            />
          ))}
      </div>
    </section>
  );
}

