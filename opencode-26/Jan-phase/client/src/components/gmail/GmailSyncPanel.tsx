'use client';

import { useEffect, useRef, useState } from 'react';
import { ApiError, toApiError } from '../../lib/api';

type Progress = {
  daysBack: number;
  cursor: string | null;
  total: number | null;
  checked: number;
  added: number;
  known: number;
  errors: number;
  state: 'idle' | 'more' | 'paused' | 'done';
};

type Props = {
  apiBase: string;
  getToken: () => Promise<string | null>;
  connected: boolean;
  email?: string;
  onNewCandidates: () => void;
  onReconnectRequired: (error: ApiError) => void;
};

const ranges = [30, 90, 180, 365];
const empty = (daysBack: number): Progress => ({
  daysBack, cursor: null, total: null, checked: 0, added: 0, known: 0, errors: 0, state: 'idle',
});

const storageKey = (email: string) => 'gmail-sync:' + email;

/** Kept per Gmail account, so a scan survives a reload or a trip to Google to reconnect. */
function loadProgress(email?: string): Progress {
  if (!email) return empty(30);
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey(email)) || 'null');
    return saved ? { ...empty(30), ...saved } : empty(30);
  } catch {
    return empty(30);
  }
}

function saveProgress(email: string | undefined, progress: Progress) {
  try {
    if (email) sessionStorage.setItem(storageKey(email), JSON.stringify(progress));
  } catch {
    // Storage can be blocked or full. The scan still works, it just won't survive a reload.
  }
}

export function clearSyncProgress(email?: string) {
  try {
    if (email) sessionStorage.removeItem(storageKey(email));
  } catch {
    // Nothing was stored.
  }
}

const plural = (count: number, word: string) => count + ' ' + word + (count === 1 ? '' : 's');
const clock = (seconds: number) =>
  Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');

export default function GmailSyncPanel({
  apiBase, getToken, connected, email, onNewCandidates, onReconnectRequired,
}: Props) {
  const [progress, setProgress] = useState(() => loadProgress(email));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [wait, setWait] = useState(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (wait <= 0) return;
    const timer = setTimeout(() => setWait(wait - 1), 1000);
    return () => clearTimeout(timer);
  }, [wait]);

  const update = (next: Progress) => {
    saveProgress(email, next);
    if (mounted.current) setProgress(next);
  };

  const scanPage = async (current: Progress) => {
    const token = await getToken();
    if (!token) throw new Error('Sign in to scan Gmail.');
    const response = await fetch(apiBase + '/api/gmail/sync', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ daysBack: current.daysBack, pageToken: current.cursor, maxResults: 50 }),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw toApiError(response, data, 'The scan failed. Please try again.');
    return data;
  };

  const scan = async (start: Progress) => {
    let current = start;
    setBusy(true);
    setMessage('');
    setWait(0);
    update(current);
    try {
      let nothingNew;
      do {
        const page = await scanPage(current);
        current = {
          ...current,
          cursor: page.nextPageToken,
          total: page.totalCount ?? current.total,
          checked: current.checked + page.scannedCount,
          added: current.added + page.newCandidatesCount,
          known: current.known + page.skippedDuplicatesCount,
          errors: current.errors + page.errorCount,
          state: page.nextPageToken ? 'more' : 'done',
        };
        update(current);
        if (page.newCandidatesCount > 0) onNewCandidates();
        // Pages an earlier scan already covered are quick, so don't make the user click through them.
        nothingNew = page.skippedDuplicatesCount === page.scannedCount;
      } while (nothingNew && current.cursor && mounted.current);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'INVALID_PAGE_TOKEN') {
        update(empty(current.daysBack));
      } else {
        update({ ...current, state: 'paused' });
      }
      if (!mounted.current) return;
      if (error instanceof ApiError && error.reconnectRequired) {
        onReconnectRequired(error);
        return;
      }
      if (error instanceof ApiError && error.retryAfter) setWait(error.retryAfter);
      setMessage(error instanceof TypeError
        ? 'Could not reach the server. Check your connection and try again.'
        : error instanceof Error ? error.message : 'The scan failed. Please try again.');
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const { state, checked, total, added, known, errors } = progress;
  const canContinue = state === 'more' || state === 'paused';
  const label = state === 'paused' ? 'Resume' : state === 'more' ? 'Load more' : state === 'done' ? 'Scan again' : 'Scan Gmail';
  const counted = total === null ? null : Math.max(total, checked);

  return (
    <section className="rounded-2xl border border-white/10 bg-[#0b0f14] p-5" aria-labelledby="gmail-sync-title">
      <h2 id="gmail-sync-title" className="text-lg font-semibold text-white">Scan Gmail</h2>
      <p className="mt-1 text-sm text-gray-400">
        Choose how far back to look. Emails you have already scanned are skipped, and nothing is added until you approve it.
      </p>

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <label htmlFor="gmail-sync-range" className="text-sm text-gray-300">Range</label>
        <select
          id="gmail-sync-range"
          value={progress.daysBack}
          disabled={busy || !connected}
          onChange={(event) => {
            setMessage('');
            update(empty(Number(event.target.value)));
          }}
          className="rounded-lg border border-white/10 bg-[#0f1319] px-3 py-2 text-sm text-white disabled:opacity-50"
        >
          {ranges.map((days) => <option key={days} value={days}>Last {days} days</option>)}
        </select>
        <button
          type="button"
          disabled={busy || !connected || wait > 0}
          onClick={() => scan(canContinue ? progress : empty(progress.daysBack))}
          className="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-black disabled:opacity-60"
        >
          {busy ? 'Scanning...' : wait > 0 ? `${label} in ${clock(wait)}` : label}
        </button>
        {canContinue && !busy && (
          <button
            type="button"
            disabled={!connected || wait > 0}
            onClick={() => scan(empty(progress.daysBack))}
            className="rounded-lg border border-white/20 px-4 py-2 text-sm text-white disabled:opacity-50"
          >
            Start over
          </button>
        )}
      </div>

      {(busy || checked > 0 || state === 'done') && (
        <div className="mt-4">
          {(busy || counted !== null || state === 'done') && (
            <progress
              aria-label="Emails checked"
              className="h-2 w-full appearance-none overflow-hidden rounded-full bg-white/10 [&::-moz-progress-bar]:bg-emerald-500 [&::-webkit-progress-bar]:bg-white/10 [&::-webkit-progress-value]:bg-emerald-500"
              max={counted || 1}
              value={state === 'done' ? counted || 1 : counted === null ? undefined : checked}
            />
          )}
          <p role="status" className="mt-2 text-sm text-gray-300">
            {checked === 0 && state === 'done'
              ? 'No matching emails in this range.'
              : checked === 0
                ? 'Looking for emails...'
                : `${state === 'done' ? 'Scan finished. ' : ''}${counted !== null && state !== 'done' ? `${checked} of ${plural(counted, 'email')}` : plural(checked, 'email')} checked. ${added} added to review, ${known} already checked.`}
          </p>
          {errors > 0 && (
            <p className="mt-1 text-sm text-amber-200">
              {plural(errors, 'email')} could not be read. The next scan will try again.
            </p>
          )}
        </div>
      )}
      {message && <p role="alert" className="mt-3 text-sm text-amber-200">{message}</p>}
      {!connected && <p className="mt-3 text-sm text-gray-400">Connect Gmail to {canContinue ? 'continue' : 'start'} scanning.</p>}
    </section>
  );
}
