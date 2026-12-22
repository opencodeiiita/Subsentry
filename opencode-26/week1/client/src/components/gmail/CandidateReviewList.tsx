'use client';

import { useAuth } from '@clerk/nextjs';
import { Check, ChevronDown, Inbox, RefreshCw, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

type Fields = {
  name: string;
  amount: string;
  currency: string;
  billingCycle: string;
  category: string;
  renewalDate: string;
};

type Candidate = {
  _id: string;
  vendorName: string;
  confidenceScore: number;
  signals: string[];
  extractedData: Omit<Fields, 'name' | 'amount' | 'renewalDate'> & {
    amount: number | null;
    renewalDate: string | null;
  };
  metadata?: { originalSender?: string; originalSubject?: string; emailTimestamp?: string };
};

type Outcome = { id: string; status?: 'APPROVED' | 'MERGED' | 'REJECTED'; error?: string };
type Row = Candidate & { fields: Fields; selected: boolean; error?: string };

const categories = ['entertainment', 'music', 'education', 'productivity', 'finance', 'health', 'other'];
const cycles = ['monthly', 'yearly', 'weekly', 'custom'];
const button = 'inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium disabled:opacity-50 transition-colors';
const primary = button + ' bg-emerald-400 text-black hover:bg-emerald-300';
const control = 'mt-1.5 block w-full min-w-0 rounded-lg border border-white/15 bg-[#10161d] px-3 py-2 text-sm text-white focus:border-emerald-400 focus:outline-none [color-scheme:dark]';

function newRow(candidate: Candidate): Row {
  const data = candidate.extractedData;
  return {
    ...candidate,
    selected: false,
    fields: {
      name: candidate.vendorName,
      amount: data.amount?.toString() ?? '',
      currency: data.currency,
      category: data.category,
      billingCycle: data.billingCycle,
      renewalDate: data.renewalDate?.slice(0, 10) ?? '',
    },
  };
}

function required(fields: Fields) {
  const missing = [];
  if (!fields.name.trim()) missing.push('name');
  if (!fields.amount.trim() || Number(fields.amount) < 0) missing.push('amount');
  if (!fields.renewalDate) missing.push('renewal date');
  if (!/^[A-Z]{3}$/.test(fields.currency)) missing.push('currency');
  return missing.join(', ');
}

export default function CandidateReviewList({ apiBaseUrl, refreshVersion }: {
  apiBaseUrl: string;
  refreshVersion: number;
}) {
  const { getToken } = useAuth();
  const [rows, setRows] = useState<Row[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [version, reload] = useState(0);
  const locked = useRef(false);
  const selected = rows.filter(row => row.selected);

  const request = useCallback(async (path: string, body?: object, signal?: AbortSignal) => {
    const token = await getToken();
    if (!token) throw new Error('Sign in to review Gmail candidates.');
    const response = await fetch(`${apiBaseUrl}/api/gmail/candidates${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
      cache: 'no-store',
    });
    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.error?.message || data.error || 'Could not review candidates.');
    }
    return data;
  }, [apiBaseUrl, getToken]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    request('?status=PENDING', undefined, signal)
      .then(({ candidates }: { candidates: Candidate[] }) => {
        if (signal.aborted) return;
        setRows(previous => {
          const drafts = new Map(previous.map(row => [row._id, row]));
          return candidates.map(candidate => drafts.get(candidate._id) ?? newRow(candidate));
        });
        setOpen(id => candidates.some(c => c._id === id) ? id : candidates[0]?._id ?? null);
        setError('');
      })
      .catch(err => { if (!signal.aborted) setError(err.message); })
      .finally(() => { if (!signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [request, refreshVersion, version]);

  function update(id: string, patch: Partial<Row>) {
    setRows(current => current.map(row => row._id === id ? { ...row, ...patch } : row));
  }

  async function decide(action: 'approve' | 'reject' | 'batch-approve', targets: Row[]) {
    if (locked.current || !targets.length) return;
    setNotice('');
    setError('');
    const invalid = targets.find(row => required(row.fields));
    if (action !== 'reject' && invalid) {
      setOpen(invalid._id);
      update(invalid._id, { error: `Check ${required(invalid.fields)} before approving.` });
      return;
    }
    locked.current = true;
    setBusy(true);
    const edits = (row: Row) => ({ ...row.fields, amount: Number(row.fields.amount) });
    const first = targets[0];
    try {
      const outcomes: Outcome[] = action === 'batch-approve'
        ? (await request('/batch-approve', {
            candidateIds: targets.map(row => row._id),
            overridesById: Object.fromEntries(targets.map(row => [row._id, edits(row)])),
          })).results
        : [await request(`/${first._id}/${action}`, action === 'reject' ? {} : edits(first))];

      const byId = new Map(outcomes.map(result => [result.id, result]));
      setRows(current => current.filter(row => !byId.get(row._id)?.status)
        .map(row => byId.has(row._id) ? { ...row, error: byId.get(row._id)?.error } : row));
      const failed = outcomes.find(result => result.error);
      if (failed) setOpen(failed.id);
      const messages = [['APPROVED', 'approved'], ['MERGED', 'matched an existing subscription'],
        ['REJECTED', 'rejected']].map(([status, label]) => {
        const count = outcomes.filter(result => result.status === status).length;
        return count ? `${count} ${label}` : '';
      });
      setNotice(messages.filter(Boolean).join(' · '));
      if (rows.length === 50) reload(v => v + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Review failed. Please retry.');
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }

  return (
    <section aria-label="Gmail candidate review" aria-busy={loading || busy}
      className="min-w-0 overflow-hidden rounded-2xl border border-white/10 bg-[#0b0f14] text-sm text-gray-300">
      <header className="flex items-start justify-between gap-3 p-5">
        <div>
          <h2 className="flex flex-wrap items-center gap-2 text-lg font-semibold text-white">
            Review candidates
            <span className="rounded-full bg-white/10 px-2 py-0.5 text-xs font-medium text-gray-300">{rows.length} pending</span>
          </h2>
          <p className="mt-1 text-gray-400">Check the details before adding a subscription.</p>
        </div>
        <button aria-label="Refresh candidates" title="Refresh candidates" disabled={loading || busy}
          onClick={() => { setLoading(true); setNotice(''); reload(v => v + 1); }}
          className={button + ' border border-white/15 hover:bg-white/10'}>
          <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
        </button>
      </header>
      {notice && <p role="status" className="px-5 pb-4 text-emerald-300">{notice}</p>}
      {error && <p role="alert" className="px-5 pb-4 text-red-300">{error}</p>}
      {loading && <p role="status" className="px-5 pb-5">Loading candidates…</p>}
      {!loading && !error && !rows.length && (
        <p className="flex items-center gap-2 border-t border-white/10 p-5 text-gray-400">
          <Inbox size={18} /> No pending candidates. Select emails above to start a review.
        </p>
      )}
      {!!rows.length && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-y border-white/10 bg-white/[.03] px-5 py-3">
          <label className="flex items-center gap-3">
            <input type="checkbox" className="size-4 accent-emerald-400" disabled={busy || loading}
              checked={selected.length === rows.length}
              onChange={e => setRows(rows.map(row => ({ ...row, selected: e.target.checked })))} />
            Select all
          </label>
          <button className={primary} disabled={busy || loading || !selected.length}
            onClick={() => decide('batch-approve', selected)}>Approve selected ({selected.length})</button>
        </div>
      )}
      <div className="divide-y divide-white/10">
        {rows.map(row => {
          const { _id: id, fields, metadata, confidenceScore } = row;
          const expanded = open === id;
          const missing = required(fields);
          const edit = (key: keyof Fields, value: string) =>
            update(id, { fields: { ...fields, [key]: value }, error: undefined });
          return (
            <article key={id} className="p-4 sm:p-5">
              <div className="flex items-center gap-3">
                <input type="checkbox" checked={row.selected} disabled={busy || loading}
                  aria-label={`Select ${row.vendorName}`} className="size-4 shrink-0 accent-emerald-400"
                  onChange={e => update(id, { selected: e.target.checked })} />
                <button aria-expanded={expanded} onClick={() => setOpen(expanded ? null : id)}
                  className="flex min-w-0 flex-1 items-center gap-3 text-left">
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <strong className="break-all text-base text-white">{row.vendorName}</strong>
                      <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${confidenceScore >= 80
                        ? 'bg-emerald-400/10 text-emerald-300' : 'bg-amber-400/10 text-amber-300'}`}>
                        {confidenceScore}% confidence
                      </span>
                    </span>
                    {!expanded && <span className="mt-1 block truncate text-xs text-gray-400">{metadata?.originalSubject || 'No subject'}</span>}
                    {missing && !row.error && <span className="mt-1 block text-xs text-amber-300">Confirm {missing}</span>}
                  </span>
                  <ChevronDown size={18} className={expanded ? 'rotate-180' : ''} />
                </button>
              </div>
              {row.error && <p role="alert" className="mt-2 text-red-300">{row.error}</p>}
              {expanded && (
                <fieldset disabled={busy || loading} className="mt-4 min-w-0 space-y-4 sm:ml-7">
                  <div className="break-words text-xs leading-5 text-gray-400">
                    <p className="text-gray-200">{metadata?.originalSubject}</p>
                    {metadata?.originalSender || 'Unknown sender'}
                    {metadata?.emailTimestamp && ` · ${new Date(metadata.emailTimestamp).toLocaleDateString()}`}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {row.signals.map(signal => <span key={signal} className="rounded-md bg-white/[.06] px-2 py-1 text-xs [overflow-wrap:anywhere]">{signal}</span>)}
                  </div>
                  <div className="grid min-w-0 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    <label>Name<input className={control} maxLength={120} required value={fields.name} onChange={e => edit('name', e.target.value)} /></label>
                    <label>Amount<input className={control} type="number" min="0" step="0.01" required placeholder="Enter amount" value={fields.amount} onChange={e => edit('amount', e.target.value)} /></label>
                    <label>Currency<input className={control} maxLength={3} required value={fields.currency} onChange={e => edit('currency', e.target.value.toUpperCase())} /></label>
                    <label>Billing cycle<select className={control} value={fields.billingCycle} onChange={e => edit('billingCycle', e.target.value)}>
                      {cycles.map(c => <option key={c} value={c}>{c[0].toUpperCase() + c.slice(1)}</option>)}
                    </select></label>
                    <label>Category<select className={control} value={fields.category} onChange={e => edit('category', e.target.value)}>
                      {categories.map(c => <option key={c} value={c}>{c[0].toUpperCase() + c.slice(1)}</option>)}
                    </select></label>
                    <label>Renewal date<input className={control} type="date" required value={fields.renewalDate} onChange={e => edit('renewalDate', e.target.value)} /></label>
                  </div>
                  <div className="flex justify-end gap-2">
                    <button className={button + ' border border-white/15 hover:text-red-300'} onClick={() => decide('reject', [row])}>
                      <X size={15} /> Reject
                    </button>
                    <button className={primary} onClick={() => decide('approve', [row])}>
                      <Check size={15} /> Approve
                    </button>
                  </div>
                </fieldset>
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
}
