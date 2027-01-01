'use client';

import * as AlertDialog from '@radix-ui/react-alert-dialog';
import { useState } from 'react';
import { toApiError } from '../../lib/api';

const CONFIRM_PHRASE = 'DELETE';
const SYNC_STORAGE_PREFIXES = ['gmail-sync:', 'subsentry:gmail-sync:'];

type Props = {
  apiBase: string;
  getToken: () => Promise<string | null>;
  onDeleted: () => void;
};

type Result = {
  deleted: Record<string, number>;
  gmailAccessRevoked: boolean | null;
};

/** Forget the resume points both Gmail scanners keep in this browser. */
function clearSyncState() {
  for (const getStorage of [() => window.localStorage, () => window.sessionStorage]) {
    try {
      const storage = getStorage();
      Object.keys(storage)
        .filter((key) => SYNC_STORAGE_PREFIXES.some((prefix) => key.startsWith(prefix)))
        .forEach((key) => storage.removeItem(key));
    } catch {
      // Storage can be blocked, in which case nothing was stored.
    }
  }
}

function summary({ deleted, gmailAccessRevoked }: Result) {
  const total = Object.values(deleted).reduce((sum, count) => sum + count, 0);
  const subscriptions = deleted.subscriptions ?? 0;
  const parts = [
    total === 0
      ? 'There was nothing left to delete.'
      : `Deleted ${total} records, including ${subscriptions} subscriptions.`,
  ];
  if (gmailAccessRevoked === false) {
    parts.push('Google did not confirm that access was removed. Check your Google account permissions.');
  }
  return parts.join(' ');
}

export default function DangerZone({ apiBase, getToken, onDeleted }: Props) {
  const [open, setOpen] = useState(false);
  const [phrase, setPhrase] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const changeOpen = (next: boolean) => {
    if (busy) return;
    setOpen(next);
    setPhrase('');
    setError('');
    if (next) setMessage('');
  };

  const deleteData = async () => {
    setBusy(true);
    setError('');
    try {
      const token = await getToken();
      if (!token) throw new Error('Sign in to delete your data.');

      const response = await fetch(`${apiBase}/api/account/data`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: phrase }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) throw toApiError(response, data, 'Failed to delete your data');

      clearSyncState();
      onDeleted();
      setMessage(summary(data as Result));
      setOpen(false);
      setPhrase('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete your data');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-2xl border border-red-500/30 bg-red-500/5 p-5">
      <h2 className="text-lg font-semibold text-red-300">Danger Zone</h2>
      <p className="mt-1 text-sm text-gray-400">
        Permanently delete your subscriptions, Gmail connection, review queue, alert rules and
        notification history. This does not delete your sign-in account.
      </p>

      {message && (
        <p role="status" className="mt-3 text-sm text-emerald-300">
          {message}
        </p>
      )}

      <AlertDialog.Root open={open} onOpenChange={changeOpen}>
        <AlertDialog.Trigger asChild>
          <button
            type="button"
            className="mt-4 rounded-lg border border-red-500/50 px-4 py-2 text-sm font-semibold text-red-300 hover:bg-red-500/10"
          >
            Delete all my data
          </button>
        </AlertDialog.Trigger>
        <AlertDialog.Portal>
          <AlertDialog.Overlay className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm" />
          <AlertDialog.Content className="fixed left-1/2 top-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-red-500/30 bg-[#0f1318] p-6">
            <AlertDialog.Title className="text-xl font-bold text-white">
              Delete all your data?
            </AlertDialog.Title>
            <AlertDialog.Description className="mt-2 text-sm text-gray-400">
              This cannot be undone. Type {CONFIRM_PHRASE} to confirm.
            </AlertDialog.Description>

            <input
              aria-label={`Type ${CONFIRM_PHRASE} to confirm`}
              autoComplete="off"
              value={phrase}
              onChange={(event) => setPhrase(event.target.value)}
              disabled={busy}
              className="mt-4 w-full rounded-lg border border-white/15 bg-[#0b0f14] px-3 py-2 text-sm text-white"
            />

            {error && (
              <p role="alert" className="mt-3 text-sm text-red-300">
                {error}
              </p>
            )}

            <div className="mt-5 flex justify-end gap-3">
              <AlertDialog.Cancel asChild>
                <button
                  type="button"
                  disabled={busy}
                  className="rounded-lg border border-white/20 px-4 py-2 text-sm text-white disabled:opacity-50"
                >
                  Cancel
                </button>
              </AlertDialog.Cancel>
              <button
                type="button"
                onClick={deleteData}
                disabled={busy || phrase !== CONFIRM_PHRASE}
                className="rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
              >
                {busy ? 'Deleting...' : 'Delete permanently'}
              </button>
            </div>
          </AlertDialog.Content>
        </AlertDialog.Portal>
      </AlertDialog.Root>
    </div>
  );
}
