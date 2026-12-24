'use client';

import { useAuth } from '@clerk/nextjs';
import { useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useState } from 'react';
import CandidateReviewList from '../../components/gmail/CandidateReviewList';
import DashboardLayout from '../components/DashboardLayout';

const API_BASE_URL =
  process.env.NEXT_PUBLIC_API_URL || 'http://localhost:5000';

type GmailStatus = {
  connected: boolean;
  email?: string;
  connectedAt?: string;
  message?: string;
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

type SyncProgress = {
  daysBack: number;
  maxResults: number;
  nextPageToken: string | null;
  resumeToken: string | null;
  totalEstimate: number;
  scannedCount: number;
  newCandidatesCount: number;
  skippedDuplicatesCount: number;
  lowConfidenceCount: number;
  errorsCount: number;
  pagesLoaded: number;
  lastError: string | null;
  retryAfter: number | null;
};

const SYNC_RANGE_OPTIONS = [
  { value: 30, label: 'Last 30 days' },
  { value: 90, label: 'Last 90 days' },
  { value: 180, label: 'Last 180 days' },
  { value: 365, label: 'Last 365 days' },
];

const SYNC_BATCH_OPTIONS = [10, 20, 50];

const gmailNotices = new Map([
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
  const [reviewVersion, refreshReview] = useState(0);
  const gmailState = useSearchParams().get('gmail');
  const [tokenWarning, setTokenWarning] = useState(false);
  const [status, setStatus] = useState<GmailStatus | null>(null);
  const [emails, setEmails] = useState<EmailPreview[]>([]);
  const [verifiedEmails, setVerifiedEmails] = useState<string[]>([]);
  const [candidateRefresh, setCandidateRefresh] = useState(0);
  const [parsedCount, setParsedCount] = useState<number | null>(null);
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
  const [daysBack, setDaysBack] = useState(90);
  const [syncLimit, setSyncLimit] = useState(20);
  const [syncProgress, setSyncProgress] = useState<SyncProgress | null>(null);

  const handleInvalidToken = useCallback((message: string, needsReconnect = false) => {
    const normalized = message.toLowerCase();
    const isInvalid =
      needsReconnect ||
      normalized.includes('token is invalid') ||
      normalized.includes('invalid encrypted token') ||
      normalized.includes('unsupported state') ||
      normalized.includes('revoked') ||
      normalized.includes('please reconnect');

    if (isInvalid) {
      setTokenWarning(true);
      setStatus({ connected: false, message: 'Gmail access was revoked or expired. Please reconnect.' });
      setEmails([]);
      setVerifiedEmails([]);
      setParsedCount(null);
      setSaveResult(null);
      setSyncProgress(null);
      return true;
    }

    return false;
  }, []);

  const [statusVersion, refreshStatus] = useState(0);
  const [candidatesRefreshKey, setCandidatesRefreshKey] = useState(0);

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
          throw new Error(data?.error || 'Failed to fetch Gmail status');
        }

        setStatus({
          connected: Boolean(data.connected),
          email: data.email,
          connectedAt: data.connectedAt,
          message: data.message,
        });
      } catch (err) {
        if (signal.aborted) return;
        const message =
          err instanceof Error ? err.message : 'Failed to fetch Gmail status';
        setError(message);
        handleInvalidToken(message);
      } finally {
        if (!signal.aborted) setBusy(null);
      }
    }

    void fetchStatus();
    return () => controller.abort();
  }, [getToken, statusVersion, handleInvalidToken]);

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
        throw new Error(data?.error || 'Failed to start OAuth flow');
      }

      window.location.href = data.authUrl;
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Failed to connect Gmail';
      setError(message);
      handleInvalidToken(message);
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
        throw new Error(data?.error || 'Failed to disconnect Gmail');
      }

      setStatus({ connected: false });
      setEmails([]);
      setVerifiedEmails([]);
      setParsedCount(null);
      setSaveResult(null);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Failed to disconnect Gmail';
      setError(message);
      handleInvalidToken(message);
    } finally {
      setBusy(null);
    }
  };

  const syncGmail = async (pageToken: string | null = null) => {
    const isResume = Boolean(pageToken);
    setError(null);
    setBusy(isResume ? 'sync-more' : 'sync');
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
          daysBack,
          maxResults: syncLimit,
          ...(pageToken ? { pageToken } : {}),
        }),
      });
      const data = await res.json();

      if (!res.ok) {
        const message = data?.error || 'Failed to sync Gmail messages';
        if (res.status === 401 || data?.needsReconnect || data?.code === 'GMAIL_TOKEN_REVOKED') {
          handleInvalidToken(message, true);
          setError(message);
          return;
        }

        if (res.status === 429) {
          setSyncProgress((prev) => ({
            daysBack,
            maxResults: syncLimit,
            nextPageToken: prev?.nextPageToken ?? pageToken,
            resumeToken: pageToken ?? prev?.nextPageToken ?? null,
            totalEstimate: prev?.totalEstimate ?? 0,
            scannedCount: prev?.scannedCount ?? 0,
            newCandidatesCount: prev?.newCandidatesCount ?? 0,
            skippedDuplicatesCount: prev?.skippedDuplicatesCount ?? 0,
            lowConfidenceCount: prev?.lowConfidenceCount ?? 0,
            errorsCount: prev?.errorsCount ?? 0,
            pagesLoaded: prev?.pagesLoaded ?? 0,
            lastError: message,
            retryAfter: data?.retryAfter ?? 60,
          }));
        }

        throw new Error(message);
      }

      const nextEmails: EmailPreview[] = Array.isArray(data.emails) ? data.emails : [];
      setEmails((prev) => {
        if (!isResume) return nextEmails;
        const seen = new Set(prev.map((item) => item.messageId));
        return [...prev, ...nextEmails.filter((item) => !seen.has(item.messageId))];
      });

      setSyncProgress((prev) => ({
        daysBack: data.daysBack ?? daysBack,
        maxResults: data.maxResults ?? syncLimit,
        nextPageToken: data.nextPageToken ?? null,
        resumeToken: null,
        totalEstimate: Math.max(
          data.totalEstimate ?? 0,
          (isResume ? prev?.scannedCount ?? 0 : 0) + (data.scannedCount ?? 0)
        ),
        scannedCount: (isResume ? prev?.scannedCount ?? 0 : 0) + (data.scannedCount ?? 0),
        newCandidatesCount:
          (isResume ? prev?.newCandidatesCount ?? 0 : 0) + (data.newCandidatesCount ?? 0),
        skippedDuplicatesCount:
          (isResume ? prev?.skippedDuplicatesCount ?? 0 : 0) +
          (data.skippedDuplicatesCount ?? 0),
        lowConfidenceCount:
          (isResume ? prev?.lowConfidenceCount ?? 0 : 0) + (data.lowConfidenceCount ?? 0),
        errorsCount: (isResume ? prev?.errorsCount ?? 0 : 0) + (data.errorsCount ?? 0),
        pagesLoaded: (isResume ? prev?.pagesLoaded ?? 0 : 0) + 1,
        lastError: null,
        retryAfter: null,
      }));

      refreshReview((version) => version + 1);
      setCandidatesRefreshKey((value) => value + 1);
      setCandidateRefresh((value) => value + 1);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Failed to sync Gmail messages';
      setError(message);
      handleInvalidToken(message);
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

      const res = await fetch(`${API_BASE_URL}/api/gmail/emails?limit=20`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || 'Failed to fetch emails');
      }

      setEmails(Array.isArray(data.emails) ? data.emails : []);
      setVerifiedEmails([]);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Failed to fetch emails';
      setError(message);
      handleInvalidToken(message);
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
        throw new Error(data?.error || 'Failed to parse emails');
      }

      setParsedCount(Array.isArray(data.parsed) ? data.parsed.length : 0);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Failed to parse emails';
      setError(message);
      handleInvalidToken(message);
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

  const stageSelected = async () => {
    if (!verifiedEmails.length) return;
    setError(null);
    setBusy('save');
    try {
      const token = await getToken?.();
      if (!token) {
        throw new Error('Sign in to queue candidates.');
      }

      const payload = verifiedEmails.length > 0 ? { messageIds: verifiedEmails } : {};

      const res = await fetch(`${API_BASE_URL}/api/gmail/save?limit=50`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ selectedMessageIds: verifiedEmails }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || 'Failed to queue candidates');
      }

      refreshReview(version => version + 1);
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
      handleInvalidToken(message);
    } finally {
      setBusy(null);
    }
  };

  const gmailNotice = tokenWarning
    ? { message: 'Gmail token invalid or expired. Please disconnect and reconnect Gmail.', tone: 'warning' }
    : gmailNotices.get(gmailState ?? '');

  return (
    <DashboardLayout title="Settings" subtitle="Gmail ingestion controls">
      <div className="space-y-6">
        {gmailNotice && (
          <div
            className={
              gmailNotice.tone === 'success'
                ? 'rounded-xl border border-emerald-500/20 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-200'
                : gmailNotice.tone === 'warning'
                  ? 'rounded-xl border border-amber-500/20 bg-amber-500/10 px-4 py-3 text-sm text-amber-200'
                  : 'rounded-xl border border-red-500/20 bg-red-500/10 px-4 py-3 text-sm text-red-200'
            }
          >
            {gmailNotice.message}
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
              {busy === 'connect' ? 'Connecting...' : 'Connect Gmail'}
            </button>

            <button
              className="px-4 py-2 rounded-lg border border-white/20 text-white text-sm disabled:opacity-50"
              onClick={disconnectGmail}
              disabled={busy === 'disconnect' || !status?.connected}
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
              {status?.connected ? 'Connected' : 'Not connected'}
            </span>
            {status?.email && (
              <span className="text-gray-400"> · {status.email}</span>
            )}
            {status?.message && (
              <span className="text-gray-400"> · {status.message}</span>
            )}
          </div>
        </div>

        <div className="rounded-2xl border border-white/10 bg-[#0b0f14] p-5">
          <h2 className="text-lg font-semibold text-white">
            Email Ingestion
          </h2>
          <p className="text-sm text-gray-400 mt-1">
            Sync incrementally by date range with safe retries, or fetch emails manually to review. Nothing is added until you approve it.
          </p>

          <div className="mt-4 flex flex-wrap items-center gap-3">
            <label className="text-xs text-gray-400" htmlFor="gmail-sync-range">
              Range
            </label>
            <select
              id="gmail-sync-range"
              value={daysBack}
              onChange={(e) => setDaysBack(Number(e.target.value))}
              disabled={Boolean(busy) || !status?.connected}
              className="px-3 py-2 rounded-lg border border-white/15 bg-[#0f1319] text-sm text-white disabled:opacity-50"
            >
              {SYNC_RANGE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>

            <label className="text-xs text-gray-400" htmlFor="gmail-sync-batch">
              Batch
            </label>
            <select
              id="gmail-sync-batch"
              value={syncLimit}
              onChange={(e) => setSyncLimit(Number(e.target.value))}
              disabled={Boolean(busy) || !status?.connected}
              className="px-3 py-2 rounded-lg border border-white/15 bg-[#0f1319] text-sm text-white disabled:opacity-50"
            >
              {SYNC_BATCH_OPTIONS.map((size) => (
                <option key={size} value={size}>
                  {size} emails
                </option>
              ))}
            </select>

            <button
              className="px-4 py-2 rounded-lg bg-emerald-500 text-black text-sm font-semibold disabled:opacity-60"
              onClick={() => void syncGmail(null)}
              disabled={Boolean(busy) || !status?.connected}
            >
              {busy === 'sync' ? 'Syncing...' : 'Sync Emails'}
            </button>

            {(syncProgress?.nextPageToken || syncProgress?.resumeToken) && (
              <button
                className="px-4 py-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 text-emerald-200 text-sm font-medium disabled:opacity-60"
                onClick={() =>
                  void syncGmail(syncProgress.resumeToken ?? syncProgress.nextPageToken)
                }
                disabled={Boolean(busy) || !status?.connected}
              >
                {busy === 'sync-more'
                  ? 'Loading more...'
                  : syncProgress.lastError
                    ? 'Resume Sync'
                    : 'Load More'}
              </button>
            )}
          </div>

          {syncProgress && (
            <div className="mt-4 rounded-xl border border-white/10 bg-[#0f1319] p-4 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-300">
                <span>
                  Synced page{syncProgress.pagesLoaded === 1 ? '' : 's'}:{' '}
                  <strong className="text-white">{syncProgress.pagesLoaded}</strong> · Window:{' '}
                  <strong className="text-white">Last {syncProgress.daysBack} days</strong>
                </span>
                <span>
                  {syncProgress.scannedCount}
                  {syncProgress.totalEstimate > 0 ? ` / ~${syncProgress.totalEstimate}` : ''}{' '}
                  scanned
                </span>
              </div>

              {syncProgress.totalEstimate > 0 && (
                <div className="h-1.5 w-full rounded-full bg-white/10 overflow-hidden">
                  <div
                    className="h-full bg-emerald-400 transition-all duration-300"
                    style={{
                      width: `${Math.min(
                        100,
                        Math.round((syncProgress.scannedCount / syncProgress.totalEstimate) * 100)
                      )}%`,
                    }}
                  />
                </div>
              )}

              <div className="flex flex-wrap gap-3 text-xs text-gray-300">
                <span>
                  New candidates:{' '}
                  <strong className="text-emerald-300">{syncProgress.newCandidatesCount}</strong>
                </span>
                <span>
                  Skipped duplicates:{' '}
                  <strong className="text-gray-200">{syncProgress.skippedDuplicatesCount}</strong>
                </span>
                <span>
                  Low confidence:{' '}
                  <strong className="text-gray-400">{syncProgress.lowConfidenceCount}</strong>
                </span>
                {syncProgress.errorsCount > 0 && (
                  <span>
                    Errors:{' '}
                    <strong className="text-red-300">{syncProgress.errorsCount}</strong>
                  </span>
                )}
              </div>

              {syncProgress.lastError && (
                <div className="text-xs text-amber-200">
                  {syncProgress.lastError}
                  {syncProgress.retryAfter ? ` (Retry in ~${syncProgress.retryAfter}s)` : ''}
                </div>
              )}
            </div>
          )}

          <div className="mt-4 pt-4 border-t border-white/10 flex flex-wrap items-center gap-3">
            <button
              className="px-4 py-2 rounded-lg border border-white/20 text-white text-sm disabled:opacity-50"
              onClick={fetchEmails}
              disabled={!!busy || !status?.connected}
            >
              {busy === 'fetch' ? 'Fetching...' : 'Fetch Emails'}
            </button>
            <button
              className="px-4 py-2 rounded-lg border border-white/20 text-white text-sm disabled:opacity-50"
              onClick={parseEmails}
              disabled={!!busy || !status?.connected}
            >
              {busy === 'parse' ? 'Parsing...' : 'Parse Emails'}
            </button>
            <button
              className="px-4 py-2 rounded-lg border border-emerald-500/40 text-emerald-200 text-sm font-semibold disabled:opacity-60"
              onClick={stageSelected}
              disabled={busy === 'save' || !status?.connected || verifiedEmails.length === 0}
            >
              {busy === 'save' ? 'Saving...' : 'Stage Selected'}
            </button>
          </div>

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
          refreshKey={candidatesRefreshKey}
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

        {status?.connected && (
          <CandidateReviewList
            apiBase={API_BASE_URL}
            getToken={getToken}
            refreshKey={candidateRefresh}
          />
        )}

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
      </div>
    </DashboardLayout>
  );
}
