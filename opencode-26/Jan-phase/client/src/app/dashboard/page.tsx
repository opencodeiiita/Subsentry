'use client';

import { EmptyState } from '@/components/ui/empty-state';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Subscription,
  getUserPreferences,
  updateUserPreferences,
} from '@/lib/api';
import { getServiceColors, getServiceIcon } from '@/lib/service-icons';
import {
  cn,
  convertCurrencyWithMeta,
  CURRENCY_OPTIONS,
  DEFAULT_FX_RATES,
  formatCurrency,
  formatDate,
  formatFxRateDate,
  getCategoryColor,
  getDaysUntilRenewal,
  isUrgentRenewal,
} from '@/lib/utils';
import { useAuth } from '@clerk/nextjs';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  Coins,
  CreditCard,
  Loader2,
  Plus,
  TrendingUp,
} from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import DashboardLayout from '../components/DashboardLayout';
import SummaryWidgets from './SummaryWidgets';
import UpcomingRenewals from './UpcomingRenewals';

const API_BASE_URL =
  process.env.NEXT_PUBLIC_API_URL || 'http://localhost:5000';

type CurrencyBreakdown = {
  currency: string;
  monthlyTotal: number;
  yearlyTotal: number;
  count: number;
  isSupported: boolean;
};

export default function Dashboard() {
  const { getToken, isLoaded, isSignedIn } = useAuth();
  const [subscriptions, setSubscriptions] = useState<Subscription[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [displayCurrency, setDisplayCurrency] = useState('USD');
  const [preferenceLoaded, setPreferenceLoaded] = useState(false);
  const [savingCurrency, setSavingCurrency] = useState(false);
  const [currencySaved, setCurrencySaved] = useState(false);
  const [analytics, setAnalytics] = useState<{
    monthlySpend?: number;
    yearlySpend?: number;
    activeCount?: number;
    trialCount?: number;
    displayCurrency?: string;
  } | null>(null);
  const [byCurrency, setByCurrency] = useState<CurrencyBreakdown[]>([]);
  const [rateTimestamp, setRateTimestamp] = useState<string | null>(null);
  const [isEstimated, setIsEstimated] = useState(false);
  const [hasMixedCurrencies, setHasMixedCurrencies] = useState(false);
  const [unsupportedCurrencies, setUnsupportedCurrencies] = useState<string[]>([]);
  const [fxRates, setFxRates] = useState<Record<string, number>>(DEFAULT_FX_RATES);

  useEffect(() => {
    if (!isLoaded) return;

    let cancelled = false;

    const loadPreference = async () => {
      if (!isSignedIn) {
        if (!cancelled) setPreferenceLoaded(true);
        return;
      }

      try {
        const token = await getToken?.();
        if (!token) {
          if (!cancelled) setPreferenceLoaded(true);
          return;
        }
        const pref = await getUserPreferences(token);
        if (cancelled) return;
        const nextCurrency = pref?.displayCurrency?.trim().toUpperCase();
        if (nextCurrency) {
          setDisplayCurrency(nextCurrency);
        }
      } catch {
        // Fall back safely to USD if preference lookup fails.
      } finally {
        if (!cancelled) setPreferenceLoaded(true);
      }
    };

    loadPreference();
    return () => {
      cancelled = true;
    };
  }, [getToken, isLoaded, isSignedIn]);

  const handleCurrencyChange = async (nextCurrency: string) => {
    setDisplayCurrency(nextCurrency);
    setCurrencySaved(false);
    setSavingCurrency(true);

    try {
      const token = await getToken?.();
      if (!token) return;
      await updateUserPreferences(token, nextCurrency);
      setCurrencySaved(true);
      window.setTimeout(() => setCurrencySaved(false), 2000);
    } catch {
      setFetchError('Display currency updated for this view, but failed to save preference.');
    } finally {
      setSavingCurrency(false);
    }
  };

  useEffect(() => {
    if (!isLoaded || !preferenceLoaded) return;

    let cancelled = false;

    const fetchData = async () => {
      if (!isSignedIn) {
        if (!cancelled) setIsLoading(false);
        return;
      }

      try {
        setFetchError(null);
        const token = await getToken?.();
        if (!token) {
          if (!cancelled) {
            setFetchError('Your session has expired. Please sign in again.');
          }
          return;
        }

        const headers: Record<string, string> = {
          Authorization: `Bearer ${token}`,
        };

        const [subscriptionsRes, analyticsRes] = await Promise.all([
          fetch(`${API_BASE_URL}/api/subscriptions`, { headers }),
          fetch(
            `${API_BASE_URL}/api/analytics/overview?displayCurrency=${encodeURIComponent(displayCurrency)}`,
            { headers }
          ),
        ]);

        if (!subscriptionsRes.ok) {
          throw new Error(`API error: ${subscriptionsRes.status}`);
        }

        const data = await subscriptionsRes.json();
        if (cancelled) return;
        setSubscriptions(Array.isArray(data.data) ? data.data : []);

        if (analyticsRes.ok) {
          const analyticsPayload = await analyticsRes.json();
          if (cancelled) return;
          setAnalytics(
            analyticsPayload?.overview
              ? {
                  ...analyticsPayload.overview,
                  displayCurrency:
                    analyticsPayload.displayCurrency || displayCurrency,
                }
              : null
          );
          setByCurrency(
            Array.isArray(analyticsPayload?.byCurrency)
              ? analyticsPayload.byCurrency
              : []
          );
          setRateTimestamp(analyticsPayload?.rateTimestamp ?? null);
          setIsEstimated(Boolean(analyticsPayload?.isEstimated));
          setHasMixedCurrencies(Boolean(analyticsPayload?.hasMixedCurrencies));
          setUnsupportedCurrencies(
            Array.isArray(analyticsPayload?.unsupportedCurrencies)
              ? analyticsPayload.unsupportedCurrencies
              : []
          );
          if (analyticsPayload?.rates && typeof analyticsPayload.rates === 'object') {
            setFxRates(analyticsPayload.rates);
          }
        }
      } catch (err) {
        if (!cancelled) {
          const message =
            err instanceof TypeError
              ? `Could not connect to the backend API at ${API_BASE_URL}. Make sure the server is running.`
              : err instanceof Error
                ? err.message
                : 'Failed to load dashboard data.';
          setFetchError(message);
        }
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    };

    fetchData();
    return () => {
      cancelled = true;
    };
  }, [getToken, isLoaded, isSignedIn, preferenceLoaded, displayCurrency]);

  const urgentRenewals = subscriptions.filter(
    (s) => s.status === 'active' && isUrgentRenewal(s.renewalDate)
  );

  // Get recent subscriptions sorted by renewal date
  const recentSubscriptions = [...subscriptions]
    .filter((s) => s.status === 'active')
    .sort(
      (a, b) =>
        new Date(a.renewalDate).getTime() - new Date(b.renewalDate).getTime()
    )
    .slice(0, 5);

  const activeCurrency = analytics?.displayCurrency || displayCurrency;

  if (isLoading) {
    return (
      <DashboardLayout
        title="Dashboard"
        subtitle="Overview of your subscriptions"
      >
        <div role="status">
          <span className="sr-only">Loading dashboard...</span>

          {/* Welcome banner */}
          <Skeleton className="mb-6 h-44 md:h-28 rounded-2xl" />

          {/* Currency selector */}
          <div className="flex justify-end mb-3">
            <Skeleton className="h-10 w-28 rounded-lg" />
          </div>

          {/* Summary widgets */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-6 mb-8">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-32 rounded-2xl" />
            ))}
          </div>

          {/* Upcoming renewals strip */}
          <Skeleton className="h-24 rounded-2xl" />

          {/* Renewal list and side panels */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            <div className="lg:col-span-2 rounded-xl border border-[#1a1a1a] bg-[#0f0f0f] p-6 space-y-3">
              <Skeleton className="mb-5 h-7 w-48" />
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} className="h-20 rounded-xl" />
              ))}
            </div>
            <div className="space-y-6">
              <Skeleton className="h-52 rounded-xl" />
              <Skeleton className="h-40 rounded-xl" />
            </div>
          </div>
        </div>
      </DashboardLayout>
    );
  }

  return (
    <DashboardLayout
      title="Dashboard"
      subtitle="Overview of your subscriptions"
    >
      {/* Welcome Banner */}
      <div className="mb-6 p-6 rounded-2xl bg-gradient-to-r from-blue-500/10 via-purple-500/10 to-pink-500/10 border border-blue-500/20">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          <div>
            <h2 className="text-xl font-semibold text-white mb-1">
              Welcome back! 👋
            </h2>
            <p className="text-gray-400">
              You have{' '}
              {urgentRenewals.length > 0 ? (
                <span className="text-amber-400 font-medium">
                  {urgentRenewals.length} upcoming renewal
                  {urgentRenewals.length > 1 ? 's' : ''}
                </span>
              ) : (
                'no urgent renewals'
              )}{' '}
              in the next 3 days.
            </p>
          </div>
          <Link
            href="/subscriptions"
            className="flex items-center gap-2 px-4 py-2 bg-white/10 hover:bg-white/20 text-white rounded-lg transition-colors"
          >
            <Plus className="w-4 h-4" />
            Add Subscription
          </Link>
        </div>
      </div>

      {/* Fetch Error Banner */}
      {fetchError && (
        <div
          role="alert"
          className="mb-6 flex items-start gap-3 rounded-xl border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-300"
        >
          <AlertTriangle className="mt-0.5 h-5 w-5 flex-shrink-0 text-red-400" />
          <p>{fetchError}</p>
        </div>
      )}

      {/* Dashboard Summary Widgets */}
      <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-[#2a2a2a] bg-[#0f0f0f] px-3 py-1 text-xs text-gray-300">
            Active currency: <strong className="text-white">{analytics?.displayCurrency || displayCurrency}</strong>
          </span>
          {(isEstimated || hasMixedCurrencies) && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-3 py-1 text-xs font-medium text-amber-300">
              Estimated conversion
              {formatFxRateDate(rateTimestamp)
                ? ` · FX rates ${formatFxRateDate(rateTimestamp)}`
                : ''}
            </span>
          )}
          {byCurrency.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {byCurrency.map((bucket) => (
                <span
                  key={bucket.currency}
                  className="rounded-full border border-[#242424] bg-[#141414] px-2.5 py-1 text-xs text-gray-300"
                >
                  {formatCurrency(bucket.monthlyTotal, bucket.currency)}/mo ({bucket.count})
                  {!bucket.isSupported ? ' · Unsupported' : ''}
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center gap-2">
          {savingCurrency && (
            <span className="inline-flex items-center gap-1 text-xs text-gray-400">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Saving…
            </span>
          )}
          {!savingCurrency && currencySaved && (
            <span className="inline-flex items-center gap-1 text-xs text-emerald-400">
              <Check className="h-3.5 w-3.5" />
              Saved
            </span>
          )}
          <div className="relative flex items-center">
            <Coins className="pointer-events-none absolute left-3 h-4 w-4 text-gray-400" />
            <select
              aria-label="Display currency"
              value={displayCurrency}
              onChange={(e) => handleCurrencyChange(e.target.value)}
              className="appearance-none rounded-lg border border-[#2a2a2a] bg-[#0f0f0f] py-2 pl-9 pr-8 text-sm font-medium text-gray-200 outline-none cursor-pointer transition-colors hover:border-[#3a3a3a] focus:border-blue-500/60 focus:ring-2 focus:ring-blue-500/20"
            >
              {CURRENCY_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            <ChevronDown className="pointer-events-none absolute right-2.5 h-4 w-4 text-gray-400" />
          </div>
        </div>
      </div>
      {unsupportedCurrencies.length > 0 && (
        <div
          role="alert"
          className="mb-4 flex items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 text-amber-400" />
          <span>
            Unsupported currency codes flagged ({unsupportedCurrencies.join(', ')}). Native amounts are shown on individual subscriptions.
          </span>
        </div>
      )}
      <SummaryWidgets
        subscriptions={subscriptions}
        displayCurrency={activeCurrency}
        analytics={analytics ?? undefined}
        rates={fxRates}
      />

      {byCurrency.length > 1 && (
        <div className="mb-8 rounded-xl border border-[#1a1a1a] bg-[#0f0f0f] px-4 py-3">
          <div className="flex flex-wrap items-center gap-2 text-xs text-gray-400">
            <span className="font-medium text-gray-300">Native totals:</span>
            {byCurrency.map((entry) => (
              <span
                key={entry.currency}
                className="inline-flex items-center gap-1 rounded-full border border-[#262626] bg-[#161616] px-2.5 py-1 text-gray-200"
              >
                {formatCurrency(entry.monthlyTotal, entry.currency)}/mo
                <span className="text-gray-500">({entry.count})</span>
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Upcoming Renewals Section */}
      <UpcomingRenewals subscriptions={subscriptions} />

      {/* Main Content Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Recent Subscriptions */}
        <div className="lg:col-span-2 bg-[#0f0f0f] rounded-xl border border-[#1a1a1a] p-6">
          <div className="flex items-center justify-between mb-5">
            <h3 className="text-lg font-semibold text-white">
              Upcoming Renewals
            </h3>
            <Link
              href="/subscriptions"
              className="text-sm text-blue-400 hover:text-blue-300 flex items-center gap-1 transition-colors"
            >
              View all <ArrowRight className="w-4 h-4" />
            </Link>
          </div>

          {recentSubscriptions.length === 0 ? (
            <EmptyState
              icon={CreditCard}
              title="No active subscriptions"
              description="Add a subscription to see your upcoming renewals here."
              action={
                <Link
                  href="/subscriptions"
                  className="inline-flex items-center gap-2 rounded-lg border border-[#2a2a2a] bg-[#161616] px-4 py-2 text-sm font-medium text-white hover:border-[#3a3a3a]"
                >
                  <Plus className="w-4 h-4" aria-hidden="true" />
                  Add your first subscription
                </Link>
              }
            />
          ) : (
            <div className="space-y-3">
              {recentSubscriptions.map((sub) => {
                const daysUntil = getDaysUntilRenewal(sub.renewalDate);
                const isUrgent = isUrgentRenewal(sub.renewalDate);
                const categoryColors = getCategoryColor(sub.category);
                const initials = sub.name
                  .split(' ')
                  .map((w) => w[0])
                  .slice(0, 2)
                  .join('')
                  .toUpperCase();

                // Get service-specific icon and colors
                const serviceIcon = getServiceIcon(sub.name);
                const serviceColors = getServiceColors(sub.name);
                const iconBg = serviceColors?.bg || categoryColors.bg;
                const iconText = serviceColors?.text || categoryColors.text;

                return (
                  <div
                    key={sub._id}
                    className={cn(
                      'flex items-center gap-4 p-4 rounded-xl border transition-colors hover:bg-[#141414]',
                      isUrgent
                        ? 'border-amber-500/30 bg-amber-500/5'
                        : 'border-[#1a1a1a]'
                    )}
                  >
                    <div
                      className={cn(
                        'w-11 h-11 rounded-xl flex items-center justify-center text-sm font-bold flex-shrink-0',
                        iconBg,
                        iconText
                      )}
                    >
                      {serviceIcon || initials}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-white truncate">
                          {sub.name}
                        </span>
                        {sub.isTrial && (
                          <span className="px-1.5 py-0.5 text-xs font-medium bg-amber-500/20 text-amber-400 rounded">
                            Trial
                          </span>
                        )}
                      </div>
                      <span className="text-sm text-gray-500">
                        {sub.category}
                      </span>
                    </div>
                    <div className="text-right hidden sm:block">
                      {(() => {
                        const nativeCurrency = (sub.currency || 'USD').toUpperCase();
                        const converted = convertCurrencyWithMeta(
                          sub.amount,
                          nativeCurrency,
                          displayCurrency,
                          fxRates
                        );
                        return (
                          <>
                            <div className="font-semibold text-white">
                              {formatCurrency(sub.amount, nativeCurrency)}
                            </div>
                            {nativeCurrency !== displayCurrency && converted.isSupported && (
                              <div className="text-[11px] text-amber-300/80">
                                ≈ {formatCurrency(converted.amount, displayCurrency)} est.
                              </div>
                            )}
                            {!converted.isSupported && (
                              <div className="text-[11px] text-amber-400">
                                Unsupported FX
                              </div>
                            )}
                            <div className="text-xs text-gray-500">
                              /{sub.billingCycle === 'yearly' ? 'year' : 'mo'}
                            </div>
                          </>
                        );
                      })()}
                    </div>
                    <div
                      className={cn(
                        'text-right',
                        isUrgent ? 'text-amber-400' : 'text-gray-400'
                      )}
                    >
                      <div className="flex items-center gap-1.5 justify-end">
                        {isUrgent && <AlertTriangle className="w-3.5 h-3.5" />}
                        <span className="text-sm font-medium">
                          {daysUntil === 0
                            ? 'Today'
                            : daysUntil === 1
                              ? 'Tomorrow'
                              : `${daysUntil}d`}
                        </span>
                      </div>
                      <div className="text-xs text-gray-500">
                        {formatDate(sub.renewalDate)}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Quick Actions & Insights */}
        <div className="space-y-6">
          {/* Quick Actions */}
          <div className="bg-[#0f0f0f] rounded-xl border border-[#1a1a1a] p-6">
            <h3 className="text-lg font-semibold text-white mb-4">
              Quick Actions
            </h3>
            <div className="space-y-3">
              <Link
                href="/subscriptions/new"
                className="flex items-center gap-3 p-3 rounded-lg bg-[#1a1a1a] hover:bg-[#2a2a2a] transition-colors"
              >
                <div className="w-10 h-10 rounded-lg bg-blue-500/20 flex items-center justify-center">
                  <Plus className="w-5 h-5 text-blue-400" />
                </div>
                <div>
                  <div className="font-medium text-white">Add Subscription</div>
                  <div className="text-xs text-gray-500">
                    Track a new service
                  </div>
                </div>
              </Link>
              <Link
                href="/analytics"
                className="flex items-center gap-3 p-3 rounded-lg bg-[#1a1a1a] hover:bg-[#2a2a2a] transition-colors"
              >
                <div className="w-10 h-10 rounded-lg bg-purple-500/20 flex items-center justify-center">
                  <TrendingUp className="w-5 h-5 text-purple-400" />
                </div>
                <div>
                  <div className="font-medium text-white">View Analytics</div>
                  <div className="text-xs text-gray-500">
                    See spending trends
                  </div>
                </div>
              </Link>
            </div>
          </div>

          {/* Spending Insight */}
          <div className="bg-gradient-to-br from-blue-500/10 to-purple-500/10 rounded-xl border border-blue-500/20 p-6">
            <div className="flex items-center gap-2 mb-3">
              <TrendingUp className="w-5 h-5 text-blue-400" />
              <h3 className="font-semibold text-white">Spending Insight</h3>
            </div>
            <p className="text-sm text-gray-400 mb-4">
              Your productivity tools account for{' '}
              <span className="text-white font-medium">
                {formatCurrency(
                  subscriptions
                    .filter(
                      (s) =>
                        s.category === 'productivity' && s.status === 'active'
                    )
                    .reduce((sum, s) => {
                      const res = convertCurrencyWithMeta(
                        s.amount,
                        s.currency || 'USD',
                        displayCurrency,
                        fxRates
                      );
                      return res.isSupported ? sum + res.amount : sum;
                    }, 0),
                  displayCurrency
                )}
              </span>{' '}
              of your monthly spend.
            </p>
            <div className="flex flex-wrap gap-2">
              {Array.from(
                new Set(
                  subscriptions
                    .filter((s) => s.status === 'active')
                    .map((s) => s.category)
                )
              ).map((category) => {
                const colors = getCategoryColor(category);
                const count = subscriptions.filter(
                  (s) => s.category === category && s.status === 'active'
                ).length;
                return (
                  <span
                    key={category}
                    className={cn(
                      'px-2 py-1 rounded-full text-xs font-medium capitalize',
                      colors.bg,
                      colors.text
                    )}
                  >
                    {category} ({count})
                  </span>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </DashboardLayout>
  );
}
