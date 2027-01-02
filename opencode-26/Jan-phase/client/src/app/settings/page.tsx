'use client';

import { useAuth } from '@clerk/nextjs';
import * as AlertDialog from '@radix-ui/react-alert-dialog';
import { AlertTriangle, Loader2, Trash2 } from 'lucide-react';
import { useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useState } from 'react';
import CandidateReviewList from '../../components/gmail/CandidateReviewList';
import GmailSync from '../../components/gmail/GmailSync';
import { clearSyncProgress } from '../../components/gmail/GmailSyncPanel';
import DashboardLayout from '../components/DashboardLayout';

const API_BASE_URL =
  process.env.NEXT_PUBLIC_API_URL || 'http://localhost:5000';

type GmailStatus = {
  connected: boolean;
  needsReconnect?: boolean;
  email?: string;
  connectedAt?: string;
  message?: string;
  reconnectRequired?: boolean;
};

type SyncProgress = {
  daysBack: number;
  pagesScanned: number;
  scannedCount: number;
  newCandidatesCount: number;
  skippedDuplicatesCount: number;
  totalEstimate: number;
  nextPageToken: string | null;
  hasStarted: boolean;
  completed: boolean;
  pausedForRetry: boolean;
};

type EmailPreview = {
  messageId: string;
  subject?: string;
  sender?: string;
  timestamp?: string;
  snippet?: string;
};

type AlertRules = {
  daysBefore: number;
  channels: string[];
  enabled: boolean;
  isDefault?: boolean;
};

type UpcomingRenewal = {
  _id: string;
  name: string;
  renewalDate: string;
  amount: number;
  currency?: string;
};

type ApiError = Error & {
  status?: number;
  reconnectRequired?: boolean;
};

function toApiError(
  res: Response,
  data: { error?: string; message?: string; reconnectRequired?: boolean } | null | undefined,
  fallback: string
): ApiError {
  const err = new Error(data?.error || data?.message || fallback) as ApiError;
  err.status = res.status;
  err.reconnectRequired = Boolean(data?.reconnectRequired);
  return err;
}

type GmailNotice = {
  message: string;
  tone: 'success' | 'error' | 'warning';
  showReconnect?: boolean;
};

const gmailNotices = new Map<string, GmailNotice>([
  ['success', { message: 'Gmail connected successfully.', tone: 'success' }],
  ['denied', { message: 'Gmail access was denied.', tone: 'error' }],
  ['error', { message: 'Gmail connection failed. Try again.', tone: 'error' }],
]);

export default function SettingsPage() {
  return (
    <Suspense fallback={null}>
      <SettingsContent />
    </Suspense>
  );
}

function SettingsContent() {
  const { getToken, userId } = useAuth();
  const gmailState = useSearchParams().get('gmail');
  const [tokenWarning, setTokenWarning] = useState<boolean>(false);
  const [status, setStatus] = useState<GmailStatus | null>(null);
  const [emails, setEmails] = useState<EmailPreview[]>([]);
  const [verifiedEmails, setVerifiedEmails] = useState<string[]>([]);
  const [candidateRefresh, setCandidateRefresh] = useState(0);
  const [parsedCount, setParsedCount] = useState<number | null>(null);
  const [daysBack, setDaysBack] = useState<number>(30);
  const [syncProgress, setSyncProgress] = useState<SyncProgress>({
    daysBack: 30,
    pagesScanned: 0,
    scannedCount: 0,
    newCandidatesCount: 0,
    skippedDuplicatesCount: 0,
    totalEstimate: 0,
    nextPageToken: null,
    hasStarted: false,
    completed: false,
    pausedForRetry: false,
  });
  const [saveResult, setSaveResult] = useState<{
    saved: number;
    skipped: number;
    errors: number;
  } | null>(null);
  const [alertRules, setAlertRules] = useState<AlertRules | null>(null);
  const [upcomingAlerts, setUpcomingAlerts] = useState<UpcomingRenewal[]>([]);
  const [alertsMessage, setAlertsMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>('status');
  const [alertsBusy, setAlertsBusy] = useState<string | null>('rules');
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleteConfirmation, setDeleteConfirmation] = useState('');
  const [deletingAccountData, setDeletingAccountData] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteResult, setDeleteResult] = useState<{
    message: string;
    totalDeleted: number;
    deleted: Record<string, number>;
  } | null>(null);

  const requireReconnect = useCallback(() => {
    setTokenWarning(true);
    setError(null);
    setStatus((current) => ({ connected: false, needsReconnect: true, email: current?.email }));
    setEmails([]);
    setVerifiedEmails([]);
    setParsedCount(null);
    setSaveResult(null);
  }, []);

  const handleInvalidToken = useCallback((message: string, force = false) => {
    const normalized = message.toLowerCase();
    const isInvalid =
      force ||
      normalized.includes('reconnect gmail') ||
      normalized.includes('token is invalid') ||
      normalized.includes('invalid encrypted token') ||
      normalized.includes('unsupported state');

    if (isInvalid) {
      requireReconnect();
      return true;
    }

    return false;
  }, [requireReconnect]);

  const handleReconnect = useCallback(
    (err: unknown) => {
      const apiErr = err as ApiError | null | undefined;
      if (apiErr?.reconnectRequired || apiErr?.status === 401) {
        requireReconnect();
        return;
      }
      if (err instanceof Error) {
        handleInvalidToken(err.message);
      }
    },
    [handleInvalidToken, requireReconnect]
  );

  const [statusVersion, refreshStatus] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;

    async function fetchStatus() {
      try {
        const token = await getToken?.();
        if (signal.aborted) return;
        setError(null);
        if (!token) {
          setStatus(null);
          return;
        }

        const res = await fetch(`${API_BASE_URL}/api/gmail/status`, {
          signal,
          headers: { Authorization: `Bearer ${token}` },
        });

        const data = await res.json();
        if (signal.aborted) return;
        if (!res.ok) {
          throw toApiError(res, data, 'Failed to fetch Gmail status');
        }

        setStatus({
          connected: Boolean(data.connected),
          needsReconnect: Boolean(data.needsReconnect),
          email: data.email,
          connectedAt: data.connectedAt,
          message: data.message,
          reconnectRequired: Boolean(data.reconnectRequired),
        });
        setTokenWarning(Boolean(data.needsReconnect));
      } catch (err) {
        if (signal.aborted) return;
        const message =
          err instanceof Error ? err.message : 'Failed to fetch Gmail status';
        setError(message);
        handleReconnect(err);
      } finally {
        if (!signal.aborted) setBusy(null);
      }
    }

    void fetchStatus();
    return () => controller.abort();
  }, [getToken, statusVersion, handleReconnect]);

  const [alertRulesVersion, refreshAlertRules] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;

    async function fetchAlertRules() {
      try {
        const token = await getToken?.();
        if (signal.aborted) return;
        setAlertsMessage(null);
        if (!token) {
          throw new Error('Sign in to load alert rules.');
        }

        const res = await fetch(`${API_BASE_URL}/api/alerts/rules`, {
          signal,
          headers: { Authorization: `Bearer ${token}` },
        });
        const data = await res.json();
        if (signal.aborted) return;
        if (!res.ok) {
          throw new Error(data?.message || 'Failed to fetch alert rules');
        }

        setAlertRules({
          daysBefore: data.daysBefore ?? 3,
          channels: data.channels ?? ['email'],
          enabled: data.enabled ?? true,
          isDefault: data.isDefault,
        });
      } catch (err) {
        if (signal.aborted) return;
        const message =
          err instanceof Error ? err.message : 'Failed to fetch alert rules';
        setAlertsMessage(message);
      } finally {
        if (!signal.aborted) setAlertsBusy(null);
      }
    }

    void fetchAlertRules();
    return () => controller.abort();
  }, [getToken, alertRulesVersion]);

  const updateAlertRules = async () => {
    setAlertsMessage(null);
    setAlertsBusy('save');
    try {
      const token = await getToken?.();
      if (!token) {
        throw new Error('Sign in to update alert rules.');
      }

      const payload = {
        daysBefore: alertRules?.daysBefore ?? 3,
        channels: alertRules?.channels ?? ['email'],
        enabled: alertRules?.enabled ?? true,
      };

      const res = await fetch(`${API_BASE_URL}/api/alerts/rules`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.message || 'Failed to update alert rules');
      }

      setAlertRules({
        daysBefore: data.daysBefore ?? 3,
        channels: data.channels ?? ['email'],
        enabled: data.enabled ?? true,
      });
      setAlertsMessage('Alert rules updated successfully.');
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Failed to update alert rules';
      setAlertsMessage(message);
    } finally {
      setAlertsBusy(null);
    }
  };

  const fetchUpcomingAlerts = async () => {
    setAlertsMessage(null);
    setAlertsBusy('upcoming');
    try {
      const token = await getToken?.();
      if (!token) {
        throw new Error('Sign in to fetch upcoming renewals.');
      }

      const res = await fetch(`${API_BASE_URL}/api/alerts/upcoming`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.message || 'Failed to fetch upcoming renewals');
      }

      setUpcomingAlerts(Array.isArray(data.subscriptions) ? data.subscriptions : []);
      if (data?.message) {
        setAlertsMessage(data.message);
      }
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Failed to fetch upcoming renewals';
      setAlertsMessage(message);
    } finally {
      setAlertsBusy(null);
    }
  };

  const connectGmail = async () => {
    setError(null);
    setBusy('connect');
    try {
      const token = await getToken?.();
      if (!token) {
        throw new Error('Sign in to connect Gmail.');
      }

      const res = await fetch(`${API_BASE_URL}/api/gmail/auth`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();

      if (!res.ok || !data?.authUrl) {
        throw toApiError(res, data, 'Failed to start OAuth flow');
      }

      window.location.href = data.authUrl;
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Failed to connect Gmail';
      setError(message);
      handleReconnect(err);
    } finally {
      setBusy(null);
    }
  };

  const disconnectGmail = async () => {
    setError(null);
    setBusy('disconnect');
    try {
      const token = await getToken?.();
      if (!token) {
        throw new Error('Sign in to disconnect Gmail.');
      }

      const res = await fetch(`${API_BASE_URL}/api/gmail/disconnect`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (!res.ok) {
        throw toApiError(res, data, 'Failed to disconnect Gmail');
      }

      clearSyncProgress(status?.email);
      setStatus({ connected: false });
      setTokenWarning(false);
      setEmails([]);
      setVerifiedEmails([]);
      setParsedCount(null);
      setSaveResult(null);
      setSyncProgress({
        daysBack,
        pagesScanned: 0,
        scannedCount: 0,
        newCandidatesCount: 0,
        skippedDuplicatesCount: 0,
        totalEstimate: 0,
        nextPageToken: null,
        hasStarted: false,
        completed: false,
        pausedForRetry: false,
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Failed to disconnect Gmail';
      setError(message);
      handleReconnect(err);
    } finally {
      setBusy(null);
    }
  };

  const fetchEmails = async () => {
    setError(null);
    setBusy('fetch');
    try {
      const token = await getToken?.();
      if (!token) {
        throw new Error('Sign in to fetch emails.');
      }

      const res = await fetch(`${API_BASE_URL}/api/gmail/emails?limit=20&daysBack=${daysBack}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (!res.ok) {
        const msg = data?.error || 'Failed to fetch emails';
        if (res.status === 401 || data?.reconnectRequired) {
          handleInvalidToken(msg, true);
        }
        throw new Error(msg);
      }

      setEmails(Array.isArray(data.emails) ? data.emails : []);
      setVerifiedEmails([]);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Failed to fetch emails';
      setError(message);
      handleReconnect(err);
    } finally {
      setBusy(null);
    }
  };

  const parseEmails = async () => {
    setError(null);
    setBusy('parse');
    try {
      const token = await getToken?.();
      if (!token) {
        throw new Error('Sign in to parse emails.');
      }

      const res = await fetch(`${API_BASE_URL}/api/gmail/parse?limit=50`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      const data = await res.json();
      if (!res.ok) {
        throw toApiError(res, data, 'Failed to parse emails');
      }

      setParsedCount(Array.isArray(data.parsed) ? data.parsed.length : 0);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Failed to parse emails';
      setError(message);
      handleReconnect(err);
    } finally {
      setBusy(null);
    }
  };

  const toggleVerified = (id: string) => {
    setVerifiedEmails((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const markAllVerified = () => {
    setVerifiedEmails(emails.map((email) => email.messageId));
  };

  const clearVerified = () => {
    setVerifiedEmails([]);
  };

  const runSync = async (isResume = false) => {
    setError(null);
    setBusy(isResume ? 'resume' : 'sync');
    const activePageToken = isResume ? syncProgress.nextPageToken : null;
    const activeDaysBack = isResume ? syncProgress.daysBack : daysBack;

    if (!isResume) {
      setSyncProgress({
        daysBack: activeDaysBack,
        pagesScanned: 0,
        scannedCount: 0,
        newCandidatesCount: 0,
        skippedDuplicatesCount: 0,
        totalEstimate: 0,
        nextPageToken: null,
        hasStarted: true,
        completed: false,
        pausedForRetry: false,
      });
    } else {
      setSyncProgress((prev) => ({
        ...prev,
        pausedForRetry: false,
      }));
    }

    try {
      const token = await getToken?.();
      if (!token) {
        throw new Error('Sign in to sync Gmail.');
      }

      const res = await fetch(`${API_BASE_URL}/api/gmail/sync`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          daysBack: activeDaysBack,
          pageToken: activePageToken,
          maxResults: 25,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        const msg = data?.error || 'Failed to sync Gmail';
        if (res.status === 401 || data?.reconnectRequired) {
          handleInvalidToken(msg, true);
        } else if (res.status === 429 || res.status >= 500) {
          setSyncProgress((prev) => ({
            ...prev,
            hasStarted: true,
            pausedForRetry: true,
          }));
        }
        throw new Error(msg);
      }

      const nextToken: string | null = data.nextPageToken ?? null;
      const pageScanned = Number(data.scannedCount ?? 0);
      const pageNew = Number(data.newCandidatesCount ?? 0);
      const pageSkipped = Number(data.skippedDuplicatesCount ?? 0);
      const estimate = Number(data.totalEstimate ?? 0);

      setSyncProgress((prev) => ({
        daysBack: activeDaysBack,
        pagesScanned: (isResume ? prev.pagesScanned : 0) + 1,
        scannedCount: (isResume ? prev.scannedCount : 0) + pageScanned,
        newCandidatesCount: (isResume ? prev.newCandidatesCount : 0) + pageNew,
        skippedDuplicatesCount: (isResume ? prev.skippedDuplicatesCount : 0) + pageSkipped,
        totalEstimate: estimate,
        nextPageToken: nextToken,
        hasStarted: true,
        completed: !nextToken,
        pausedForRetry: false,
      }));

      setCandidateRefresh((value) => value + 1);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to sync Gmail';
      setError(message);
      handleInvalidToken(message);
    } finally {
      setBusy(null);
    }
  };

  const stageSelected = async () => {
    if (!verifiedEmails.length) return;
    setError(null);
    setBusy('save');
    try {
      const token = await getToken?.();
      if (!token) {
        throw new Error('Sign in to queue candidates.');
      }

      const res = await fetch(`${API_BASE_URL}/api/gmail/save?limit=50`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messageIds: verifiedEmails,
          selectedMessageIds: verifiedEmails,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        const msg = data?.error || 'Failed to queue candidates';
        if (res.status === 401 || data?.reconnectRequired) {
          handleInvalidToken(msg, true);
        }
        throw new Error(msg);
      }

      setVerifiedEmails([]);
      setSaveResult({
        saved: data.saved ?? 0,
        skipped: data.skipped ?? 0,
        errors: data.errors ?? 0,
      });
      setCandidateRefresh((value) => value + 1);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Failed to queue candidates';
      setError(message);
      handleReconnect(err);
    } finally {
      setBusy(null);
    }
  };

  const handleDeleteAccountData = async () => {
    if (deleteConfirmation !== 'DELETE' || deletingAccountData) return;
    setDeletingAccountData(true);
    setDeleteError(null);
    setDeleteResult(null);

    try {
      const token = await getToken?.();
      if (!token) {
        throw new Error('Authentication required. Please sign in again.');
      }

      const res = await fetch(`${API_BASE_URL}/api/account/data`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ confirm: 'DELETE' }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(data?.message || data?.error || 'Failed to delete account data');
      }

      // Reset local Gmail, sync, candidate, and alert state immediately.
      setTokenWarning(false);
      setError(null);
      setStatus({ connected: false, needsReconnect: false });
      setEmails([]);
      setVerifiedEmails([]);
      setParsedCount(null);
      setSaveResult(null);
      setSyncProgress({
        daysBack: 30,
        pagesScanned: 0,
        scannedCount: 0,
        newCandidatesCount: 0,
        skippedDuplicatesCount: 0,
        totalEstimate: 0,
        nextPageToken: null,
        hasStarted: false,
        completed: false,
        pausedForRetry: false,
      });
      if (userId) {
        clearSyncProgress(userId);
      }
      setAlertRules({ daysBefore: 3, channels: ['email'], enabled: true, isDefault: true });
      setUpcomingAlerts([]);
      setAlertsMessage(null);
      setCandidateRefresh((value) => value + 1);

      setDeleteResult({
        message: data?.message || 'Account data permanently deleted',
        totalDeleted: Number(data?.totalDeleted ?? 0),
        deleted: data?.deleted && typeof data.deleted === 'object' ? data.deleted : {},
      });
      setDeleteConfirmation('');
      setDeleteDialogOpen(false);
    } catch (err) {
      setDeleteError(
        err instanceof Error ? err.message : 'Failed to delete account data'
      );
    } finally {
      setDeletingAccountData(false);
    }
  };

  const gmailNotice: GmailNotice | undefined = tokenWarning
    ? {
        message: 'Your Gmail access has expired or was revoked. Reconnect Gmail to keep scanning.',
        tone: 'warning',
        showReconnect: true,
      }
    : gmailNotices.get(gmailState ?? '');

  return (
    <DashboardLayout title="Settings" subtitle="Gmail ingestion controls">
      <div className="space-y-6">
        {gmailNotice && (
          <div
            role="status"
            aria-live="polite"
            className={
              gmailNotice.tone === 'success'
                ? 'rounded-xl border border-emerald-500/20 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-200 flex flex-wrap items-center justify-between gap-3'
                : gmailNotice.tone === 'warning'
                  ? 'rounded-xl border border-amber-500/20 bg-amber-500/10 px-4 py-3 text-sm text-amber-200 flex flex-wrap items-center justify-between gap-3'
                  : 'rounded-xl border border-red-500/20 bg-red-500/10 px-4 py-3 text-sm text-red-200 flex flex-wrap items-center justify-between gap-3'
            }
          >
            <span>{gmailNotice.message}</span>
            {'showReconnect' in gmailNotice && gmailNotice.showReconnect && (
              <button
                type="button"
                onClick={connectGmail}
                disabled={busy === 'connect'}
                className="px-3 py-1.5 rounded-lg bg-amber-300 text-black text-xs font-semibold disabled:opacity-60"
              >
                {busy === 'connect' ? 'Reconnecting...' : 'Reconnect Gmail'}
              </button>
            )}
          </div>
        )}

        {error && (
          <div className="rounded-xl border border-red-500/20 bg-red-500/10 px-4 py-3 text-sm text-red-200">
            {error}
          </div>
        )}

        <div className="rounded-2xl border border-white/10 bg-[#0b0f14] p-5">
          <h2 className="text-lg font-semibold text-white">Gmail Connection</h2>
          <p className="text-sm text-gray-400 mt-1">
            Connect your Gmail (read-only) to auto-detect subscriptions.
          </p>

          <div className="mt-4 flex flex-wrap items-center gap-3">
            <button
              className="px-4 py-2 rounded-lg bg-white text-black text-sm font-semibold disabled:opacity-60"
              onClick={connectGmail}
              disabled={busy === 'connect'}
            >
              {busy === 'connect' ? 'Connecting...' : tokenWarning ? 'Reconnect Gmail' : 'Connect Gmail'}
            </button>

            <button
              className="px-4 py-2 rounded-lg border border-white/20 text-white text-sm disabled:opacity-50"
              onClick={disconnectGmail}
              disabled={busy === 'disconnect' || !(status?.connected || status?.needsReconnect)}
            >
              {busy === 'disconnect' ? 'Disconnecting...' : 'Disconnect'}
            </button>

            <button
              className="px-4 py-2 rounded-lg border border-white/20 text-white text-sm disabled:opacity-50"
              onClick={() => {
                setBusy('status');
                refreshStatus((version) => version + 1);
              }}
              disabled={busy === 'status'}
            >
              {busy === 'status' ? 'Refreshing...' : 'Refresh Status'}
            </button>
          </div>

          <div className="mt-4 text-sm text-gray-300">
            Status:{' '}
            <span className="font-semibold">
              {status?.connected ? 'Connected' : tokenWarning ? 'Reconnect needed' : 'Not connected'}
            </span>
            {status?.email && (
              <span className="text-gray-400"> · {status.email}</span>
            )}
            {status?.message && !status.reconnectRequired && (
              <span className="text-gray-400"> · {status.message}</span>
            )}
          </div>
        </div>

        {status?.connected && (
          <GmailSync
            key={`${userId}:${status.email}`}
            storageKey={`subsentry:gmail-sync:${userId}:${status.email}`}
            apiBase={API_BASE_URL}
            getToken={getToken}
            onSynced={() => setCandidateRefresh((value) => value + 1)}
            onReconnect={requireReconnect}
          />
        )}

        <div className="rounded-2xl border border-white/10 bg-[#0b0f14] p-5">
          <h2 className="text-lg font-semibold text-white">
            Email Ingestion & Incremental Sync
          </h2>
          <p className="text-sm text-gray-400 mt-1">
            Pick a lookback window, sync incrementally with duplicate protection, or fetch individual messages to verify.
          </p>

          <div className="mt-4 flex flex-wrap items-end gap-3">
            <div>
              <label htmlFor="sync-days-back" className="block text-xs text-gray-400 mb-1">
                Scan Range
              </label>
              <select
                id="sync-days-back"
                value={daysBack}
                onChange={(e) => setDaysBack(Number(e.target.value))}
                disabled={!!busy}
                className="px-3 py-2 rounded-lg border border-white/15 bg-[#0f1319] text-sm text-white disabled:opacity-50"
              >
                <option value={30}>Last 30 days</option>
                <option value={90}>Last 90 days</option>
                <option value={180}>Last 6 months (180d)</option>
                <option value={365}>Last 1 year (365d)</option>
              </select>
            </div>

            <button
              type="button"
              className="px-4 py-2 rounded-lg bg-emerald-500 text-black text-sm font-semibold disabled:opacity-50"
              onClick={() => void runSync(false)}
              disabled={!!busy || !status?.connected}
            >
              {busy === 'sync' ? 'Syncing...' : 'Sync Emails'}
            </button>

            {(syncProgress.nextPageToken || syncProgress.pausedForRetry) && (
              <button
                type="button"
                className="px-4 py-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 text-emerald-200 text-sm font-medium disabled:opacity-50"
                onClick={() => void runSync(true)}
                disabled={!!busy || !status?.connected}
              >
                {busy === 'resume'
                  ? 'Loading more...'
                  : syncProgress.pausedForRetry
                    ? 'Resume Sync'
                    : 'Load More / Resume'}
              </button>
            )}

            <button
              type="button"
              className="px-4 py-2 rounded-lg border border-white/20 text-white text-sm disabled:opacity-50"
              onClick={fetchEmails}
              disabled={!!busy || !status?.connected}
            >
              {busy === 'fetch' ? 'Fetching...' : 'Fetch Emails'}
            </button>
            <button
              type="button"
              className="px-4 py-2 rounded-lg border border-white/20 text-white text-sm disabled:opacity-50"
              onClick={parseEmails}
              disabled={!!busy || !status?.connected}
            >
              {busy === 'parse' ? 'Parsing...' : 'Parse Emails'}
            </button>
            <button
              type="button"
              className="px-4 py-2 rounded-lg border border-white/20 text-white text-sm disabled:opacity-50"
              onClick={stageSelected}
              disabled={busy === 'save' || !status?.connected || verifiedEmails.length === 0}
            >
              {busy === 'save' ? 'Saving...' : 'Stage Selected'}
            </button>
          </div>

          {(syncProgress.hasStarted || busy === 'sync' || busy === 'resume') && (
            <div className="mt-4 rounded-xl border border-white/10 bg-[#0f1319] p-4 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-300">
                <span>
                  {busy === 'sync' || busy === 'resume'
                    ? `Scanning last ${syncProgress.daysBack} days...`
                    : syncProgress.pausedForRetry
                      ? 'Sync paused after transient error — click Resume Sync to continue from last cursor.'
                      : syncProgress.completed
                        ? `Sync complete for last ${syncProgress.daysBack} days.`
                        : `Page ${syncProgress.pagesScanned} complete — more emails available.`}
                </span>
                <span className="text-gray-400">
                  Pages: {syncProgress.pagesScanned}
                  {syncProgress.totalEstimate > 0
                    ? ` · Est. matching: ${syncProgress.totalEstimate}`
                    : ''}
                </span>
              </div>

              <progress
                max={
                  syncProgress.totalEstimate > syncProgress.scannedCount
                    ? syncProgress.totalEstimate
                    : Math.max(syncProgress.scannedCount, 1)
                }
                value={
                  busy === 'sync' && syncProgress.scannedCount === 0
                    ? undefined
                    : syncProgress.completed && syncProgress.totalEstimate === 0
                      ? Math.max(syncProgress.scannedCount, 1)
                      : syncProgress.scannedCount
                }
                aria-label="Gmail sync progress"
                className="w-full h-2 rounded-full overflow-hidden accent-emerald-400"
              />

              <div className="flex flex-wrap gap-4 text-xs text-gray-300">
                <span>Scanned: {syncProgress.scannedCount}</span>
                <span className="text-emerald-300">
                  New candidates: {syncProgress.newCandidatesCount}
                </span>
                <span className="text-gray-400">
                  Duplicates skipped: {syncProgress.skippedDuplicatesCount}
                </span>
              </div>
            </div>
          )}

          <div className="mt-4 text-sm text-gray-300 space-y-1">
            <div>Fetched emails: {emails.length}</div>
            <div>Parsed candidates: {parsedCount ?? '-'}</div>
            {verifiedEmails.length > 0 && (
              <div className="text-emerald-300">
                Selected verified emails: {verifiedEmails.length} (will save only checked emails)
              </div>
            )}
            {saveResult && (
              <div>
                Added to review: {saveResult.saved} · Skipped: {saveResult.skipped} ·
                Errors: {saveResult.errors}
              </div>
            )}
          </div>
        </div>

        <CandidateReviewList
          apiBase={API_BASE_URL}
          getToken={getToken}
          refreshKey={candidateRefresh}
        />

        <div className="rounded-2xl border border-white/10 bg-[#0b0f14] p-5">
          <h2 className="text-lg font-semibold text-white">
            Renewal Alert Rules
          </h2>
          <p className="text-sm text-gray-400 mt-1">
            Control how early you want to be notified about renewals.
          </p>

          <div className="mt-4 flex flex-wrap items-center gap-3">
            <label className="text-sm text-gray-300">Window</label>
            <select
              value={alertRules?.daysBefore ?? 3}
              onChange={(e) =>
                setAlertRules((prev) => ({
                  daysBefore: Number(e.target.value),
                  channels: prev?.channels ?? ['email'],
                  enabled: prev?.enabled ?? true,
                }))
              }
              className="px-3 py-2 rounded-lg border border-white/10 bg-[#0f1319] text-sm text-white"
            >
              {[3, 7, 14, 21, 30].map((day) => (
                <option key={day} value={day}>
                  {day} days
                </option>
              ))}
            </select>

            <label className="text-sm text-gray-300 ml-2">Enabled</label>
            <input
              type="checkbox"
              checked={alertRules?.enabled ?? true}
              onChange={(e) =>
                setAlertRules((prev) => ({
                  daysBefore: prev?.daysBefore ?? 3,
                  channels: prev?.channels ?? ['email'],
                  enabled: e.target.checked,
                }))
              }
              className="accent-emerald-400 h-4 w-4"
            />

            <button
              onClick={updateAlertRules}
              disabled={alertsBusy === 'save'}
              className="px-4 py-2 rounded-lg bg-white text-black text-sm font-semibold disabled:opacity-60"
            >
              {alertsBusy === 'save' ? 'Saving...' : 'Save Rules'}
            </button>
            <button
              onClick={fetchUpcomingAlerts}
              disabled={alertsBusy === 'upcoming'}
              className="px-4 py-2 rounded-lg border border-white/20 text-white text-sm disabled:opacity-50"
            >
              {alertsBusy === 'upcoming' ? 'Checking...' : 'Check Upcoming'}
            </button>
            <button
              onClick={() => {
                setAlertsBusy('rules');
                refreshAlertRules((version) => version + 1);
              }}
              disabled={alertsBusy === 'rules'}
              className="px-3 py-2 rounded-lg border border-white/20 text-white text-sm disabled:opacity-50"
            >
              Refresh Rules
            </button>
          </div>

          {alertsMessage && (
            <div className="mt-3 text-sm text-amber-200">
              {alertsMessage}
            </div>
          )}

          <div className="mt-4 text-sm text-gray-400">
            Upcoming renewals: {upcomingAlerts.length}
          </div>

          {upcomingAlerts.length > 0 && (
            <div className="mt-3 space-y-2">
              {upcomingAlerts.slice(0, 6).map((sub) => (
                <div
                  key={sub._id}
                  className="flex items-center justify-between rounded-lg border border-white/10 bg-[#0f1319] px-4 py-2 text-sm text-gray-300"
                >
                  <div className="min-w-0">
                    <div className="truncate text-white">{sub.name}</div>
                    <div className="text-xs text-gray-500">
                      {new Date(sub.renewalDate).toLocaleDateString()}
                    </div>
                  </div>
                  <div className="text-sm text-gray-200">
                    {sub.currency ? sub.currency : 'USD'} {sub.amount?.toFixed(2)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {emails.length > 0 && (
          <div className="rounded-2xl border border-white/10 bg-[#0b0f14] p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-lg font-semibold text-white">Verify fetched emails</h2>
                <p className="text-sm text-gray-400 mt-1">
                  Review the messages fetched from Gmail before parsing.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={markAllVerified}
                  className="px-3 py-1.5 rounded-lg border border-white/20 text-white text-xs disabled:opacity-50"
                  disabled={!emails.length}
                >
                  Select all
                </button>
                <button
                  onClick={clearVerified}
                  className="px-3 py-1.5 rounded-lg border border-white/20 text-white text-xs disabled:opacity-50"
                  disabled={!verifiedEmails.length}
                >
                  Clear
                </button>
                <span className="text-xs text-gray-400">
                  Verified: {verifiedEmails.length}/{emails.length}
                </span>
              </div>
            </div>

            <div className="mt-4 grid gap-3">
              {emails.map((email) => {
                const isVerified = verifiedEmails.includes(email.messageId);
                return (
                  <label
                    key={email.messageId}
                    className={`flex items-start gap-3 rounded-xl border px-4 py-3 text-sm transition-colors ${
                      isVerified
                        ? 'border-emerald-500/40 bg-emerald-500/10'
                        : 'border-white/10 bg-[#0f1319] hover:border-white/20'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={isVerified}
                      onChange={() => toggleVerified(email.messageId)}
                      className="mt-1 accent-emerald-400"
                    />
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-white truncate">
                          {email.subject || 'Untitled'}
                        </span>
                        {isVerified && (
                          <span className="text-xs text-emerald-300">Verified</span>
                        )}
                      </div>
                      <div className="text-xs text-gray-400 mt-1">
                        {email.sender || 'Unknown sender'} ·{' '}
                        {email.timestamp ? new Date(email.timestamp).toLocaleString() : 'Unknown date'}
                      </div>
                      {email.snippet && (
                        <p className="text-xs text-gray-500 mt-2 line-clamp-2">
                          {email.snippet}
                        </p>
                      )}
                    </div>
                  </label>
                );
              })}
            </div>
          </div>
        )}

        <div className="rounded-2xl border border-red-500/30 bg-red-950/10 p-5">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="max-w-2xl">
              <div className="flex items-center gap-2 text-red-400">
                <AlertTriangle className="h-5 w-5 shrink-0" aria-hidden="true" />
                <h2 className="text-lg font-semibold">Danger Zone</h2>
              </div>
              <p className="mt-1 text-sm text-gray-300">
                Permanently delete all of your SubSentry data, including subscriptions, Gmail
                connection tokens, OAuth states, review candidates, ignored emails, alert rules,
                and notification history. This action cannot be undone.
              </p>
            </div>

            <AlertDialog.Root
              open={deleteDialogOpen}
              onOpenChange={(open) => {
                if (deletingAccountData) return;
                setDeleteDialogOpen(open);
                if (!open) {
                  setDeleteConfirmation('');
                  setDeleteError(null);
                }
              }}
            >
              <AlertDialog.Trigger asChild>
                <button
                  type="button"
                  className="inline-flex items-center gap-2 rounded-lg border border-red-500/40 bg-red-500/15 px-4 py-2 text-sm font-semibold text-red-200 transition-colors hover:bg-red-500/25 disabled:opacity-50"
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                  Delete all account data
                </button>
              </AlertDialog.Trigger>

              <AlertDialog.Portal>
                <AlertDialog.Overlay className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm" />
                <AlertDialog.Content className="fixed left-1/2 top-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-red-500/30 bg-[#0d1117] p-6 shadow-2xl">
                  <AlertDialog.Title className="flex items-center gap-2 text-lg font-semibold text-white">
                    <AlertTriangle className="h-5 w-5 text-red-400" aria-hidden="true" />
                    Confirm permanent deletion
                  </AlertDialog.Title>
                  <AlertDialog.Description className="mt-2 text-sm text-gray-300">
                    This will permanently erase all your SubSentry records across subscriptions,
                    Gmail tokens, candidates, ignored emails, OAuth states, alert rules, and
                    notification logs. Type <strong className="text-white">DELETE</strong> below to
                    confirm.
                  </AlertDialog.Description>

                  <div className="mt-4">
                    <label
                      htmlFor="delete-account-confirm"
                      className="block text-xs font-medium text-gray-400"
                    >
                      Confirmation phrase
                    </label>
                    <input
                      id="delete-account-confirm"
                      type="text"
                      value={deleteConfirmation}
                      onChange={(e) => setDeleteConfirmation(e.target.value)}
                      placeholder="DELETE"
                      autoComplete="off"
                      disabled={deletingAccountData}
                      className="mt-1.5 w-full rounded-lg border border-white/15 bg-black/40 px-3 py-2 text-sm text-white outline-none focus:border-red-400"
                    />
                  </div>

                  {deleteError && (
                    <div
                      role="alert"
                      className="mt-3 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-200"
                    >
                      {deleteError}
                    </div>
                  )}

                  <div className="mt-5 flex items-center justify-end gap-2">
                    <AlertDialog.Cancel asChild>
                      <button
                        type="button"
                        disabled={deletingAccountData}
                        className="rounded-lg border border-white/15 px-4 py-2 text-sm text-gray-300 transition-colors hover:bg-white/5 disabled:opacity-50"
                      >
                        Cancel
                      </button>
                    </AlertDialog.Cancel>
                    <button
                      type="button"
                      onClick={() => void handleDeleteAccountData()}
                      disabled={deleteConfirmation !== 'DELETE' || deletingAccountData}
                      className="inline-flex items-center gap-2 rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-red-500 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {deletingAccountData && (
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                      )}
                      {deletingAccountData ? 'Deleting...' : 'Permanently delete'}
                    </button>
                  </div>
                </AlertDialog.Content>
              </AlertDialog.Portal>
            </AlertDialog.Root>
          </div>

          {deleteResult && (
            <div
              role="status"
              aria-live="polite"
              className="mt-4 rounded-xl border border-emerald-500/25 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-200"
            >
              <p className="font-medium">
                {deleteResult.message} ({deleteResult.totalDeleted}{' '}
                {deleteResult.totalDeleted === 1 ? 'record' : 'records'} removed).
              </p>
              <p className="mt-1 text-xs text-emerald-200/80">
                Subscriptions: {deleteResult.deleted.subscriptions ?? 0} · Gmail tokens:{' '}
                {deleteResult.deleted.gmailTokens ?? 0} · Candidates:{' '}
                {deleteResult.deleted.subscriptionCandidates ?? 0} · Ignored emails:{' '}
                {deleteResult.deleted.ignoredEmails ?? 0} · OAuth states:{' '}
                {deleteResult.deleted.oauthStates ?? 0} · Alert rules:{' '}
                {deleteResult.deleted.alertRules ?? 0} · Notifications:{' '}
                {deleteResult.deleted.notificationLogs ?? 0}
              </p>
            </div>
          )}
        </div>
      </div>
    </DashboardLayout>
  );
}
