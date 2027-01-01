'use client';

import { useState } from 'react';

const RANGES = [30, 90, 180, 365];
const PAGE_SIZE = 50;

type Progress = {
  daysBack: number;
  nextPageToken: string | null;
  pages: number;
  scanned: number;
  added: number;
  duplicates: number;
  failed: number;
};

type Props = {
  apiBase: string;
  getToken: () => Promise<string | null>;
  storageKey: string;
  onSynced: () => void;
  onReconnect: () => void;
  onScanningChange?: (scanning: boolean) => void;
};

const newScan = (daysBack: number): Progress => ({
  daysBack, nextPageToken: null, pages: 0, scanned: 0, added: 0, duplicates: 0, failed: 0,
});

const readSaved = (key: string): Progress | null => {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
    return saved && RANGES.includes(saved.daysBack) && saved.nextPageToken ? saved : null;
  } catch {
    return null;
  }
};

const save = (key: string, progress: Progress | null) => {
  try {
    if (progress?.nextPageToken) localStorage.setItem(key, JSON.stringify(progress));
    else localStorage.removeItem(key);
  } catch {
    // Storage can be blocked; the scan still works without it.
  }
};

const errorText = (data: { error?: string | { message?: string } } | null) =>
  (typeof data?.error === 'string' ? data.error : data?.error?.message) || 'The scan failed. Please try again.';

export default function GmailSync({ apiBase, getToken, storageKey, onSynced, onReconnect, onScanningChange }: Props) {
  const [progress, setProgress] = useState(() => readSaved(storageKey));
  const [daysBack, setDaysBack] = useState(progress?.daysBack ?? 90);
  const [paused, setPaused] = useState(progress !== null);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState('');

  const update = (next: Progress | null) => {
    setProgress(next);
    save(storageKey, next);
  };

  const scan = async (from: Progress) => {
    setError('');
    setScanning(true);
    onScanningChange?.(true);
    setProgress(from);
    try {
      const token = await getToken();
      if (!token) throw new Error('Sign in to scan Gmail.');

      const response = await fetch(`${apiBase}/api/gmail/sync`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          daysBack: from.daysBack, maxResults: PAGE_SIZE, pageToken: from.nextPageToken,
        }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        if (data?.needsReconnect) return onReconnect();
        if (data?.restartRequired) {
          update(null);
          setPaused(false);
        }
        throw new Error(errorText(data));
      }

      update({
        daysBack: from.daysBack,
        nextPageToken: data.nextPageToken,
        pages: from.pages + 1,
        scanned: from.scanned + data.scannedCount,
        added: from.added + data.newCandidatesCount,
        duplicates: from.duplicates + data.skippedDuplicatesCount,
        failed: from.failed + data.failedCount,
      });
      setPaused(false);
      if (data.newCandidatesCount > 0) onSynced();
    } catch (err) {
      setPaused(true);
      setError(err instanceof TypeError ? 'Could not reach the server. Please try again.'
        : err instanceof Error ? err.message : 'The scan failed. Please try again.');
    } finally {
      setScanning(false);
      onScanningChange?.(false);
    }
  };

  const changeRange = (days: number) => {
    setDaysBack(days);
    setError('');
    setPaused(false);
    update(null);
  };

  const canContinue = Boolean(progress && (progress.nextPageToken || (paused && progress.pages === 0)));
  const finished = Boolean(progress && progress.pages > 0 && !progress.nextPageToken && !scanning);
  const summary = scanning
    ? `Scanning page ${(progress?.pages ?? 0) + 1}…`
    : finished
      ? `Done. Checked every matching email from the last ${progress?.daysBack} days.`
      : paused
        ? `Paused after ${progress?.pages ?? 0} ${progress?.pages === 1 ? 'page' : 'pages'}. Resume to pick up where it stopped.`
        : 'There are older emails left in this range.';

  return (
    <section className="rounded-2xl border border-white/10 bg-[#0b0f14] p-5">
      <h2 className="text-lg font-semibold text-white">Scan Gmail</h2>
      <p className="mt-1 text-sm text-gray-400">
        Look through billing emails and add new finds to the review list. Emails you have already scanned in are skipped.
      </p>

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm text-gray-300">
          Scan range
          <select
            value={daysBack}
            disabled={scanning}
            onChange={(event) => changeRange(Number(event.target.value))}
            className="rounded-lg border border-white/10 bg-[#0f1319] px-3 py-2 text-sm text-white disabled:opacity-50"
          >
            {RANGES.map((days) => (
              <option key={days} value={days}>
                {days === 365 ? 'Last year' : `Last ${days} days`}
              </option>
            ))}
          </select>
        </label>
        {canContinue && progress && (
          <button
            type="button"
            disabled={scanning}
            onClick={() => scan(progress)}
            className="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-black disabled:opacity-60"
          >
            {scanning ? 'Scanning…' : paused ? 'Resume' : 'Load more'}
          </button>
        )}
        {(!canContinue || !scanning) && (
          <button
            type="button"
            disabled={scanning}
            onClick={() => scan(newScan(daysBack))}
            className={canContinue
              ? 'rounded-lg border border-white/20 px-4 py-2 text-sm text-white'
              : 'rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-black disabled:opacity-60'}
          >
            {scanning ? 'Scanning…' : progress ? 'Start over' : 'Start scan'}
          </button>
        )}
      </div>

      {progress && (
        <div className="mt-4">
          {(scanning || finished) && (
            <div
              role="progressbar"
              aria-label="Gmail scan"
              aria-valuetext={summary}
              className="h-1.5 overflow-hidden rounded-full bg-white/10"
            >
              <div className={`h-full rounded-full bg-emerald-400 ${scanning ? 'w-1/2 animate-pulse' : 'w-full'}`} />
            </div>
          )}
          <p role="status" className="mt-2 text-sm text-gray-300">{summary}</p>
          <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[
              ['Emails scanned', progress.scanned],
              ['New for review', progress.added],
              ['Already processed', progress.duplicates],
              ['Could not be read', progress.failed],
            ].map(([label, value]) => (
              <div key={label} className="rounded-lg border border-white/10 bg-[#0f1319] px-3 py-2">
                <dt className="text-xs text-gray-400">{label}</dt>
                <dd className="text-lg font-semibold text-white">{value}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      {error && <p role="alert" className="mt-3 text-sm text-red-200">{error}</p>}
    </section>
  );
}
