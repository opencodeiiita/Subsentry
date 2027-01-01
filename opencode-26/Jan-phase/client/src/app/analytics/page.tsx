'use client';

import { Card } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Skeleton } from '@/components/ui/skeleton';
import { getUserPreferences, updateUserPreferences } from '@/lib/api';
import {
  CURRENCY_OPTIONS,
  formatCurrency,
  formatFxRateDate,
  getCategoryColor,
} from '@/lib/utils';
import { useAuth } from '@clerk/nextjs';
import { MotionConfig } from 'framer-motion';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Check,
  ChevronDown,
  Coins,
  Loader2,
  TrendingUp,
} from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import DashboardLayout from '../components/DashboardLayout';

const API_BASE_URL =
  process.env.NEXT_PUBLIC_API_URL || 'http://localhost:5000';

type Overview = {
  monthlySpend: number;
  yearlySpend: number;
  activeCount: number;
  trialCount: number;
  displayCurrency?: string;
  isEstimated?: boolean;
  hasMixedCurrencies?: boolean;
  rateTimestamp?: string;
  rateSource?: string;
  unsupportedCount?: number;
  unsupportedCurrencies?: string[];
};

type CurrencyBreakdown = {
  currency: string;
  monthlyTotal: number;
  yearlyTotal: number;
  count: number;
  isSupported?: boolean;
};

type CategoryBreakdown = {
  category: string;
  spend: number;
  percentage: number;
};

type TrendPoint = {
  month: string;
  amount: number;
};

export default function AnalyticsPage() {
  const { getToken, isLoaded, isSignedIn } = useAuth();
  const [overview, setOverview] = useState<Overview | null>(null);
  const [byCurrency, setByCurrency] = useState<CurrencyBreakdown[]>([]);
  const [categories, setCategories] = useState<CategoryBreakdown[]>([]);
  const [trendSeries, setTrendSeries] = useState<TrendPoint[]>([]);
  const [displayCurrency, setDisplayCurrency] = useState('USD');
  const [preferenceLoaded, setPreferenceLoaded] = useState(false);
  const [savingCurrency, setSavingCurrency] = useState(false);
  const [currencySaved, setCurrencySaved] = useState(false);
  const [activeCurrency, setActiveCurrency] = useState('USD');
  const [rateTimestamp, setRateTimestamp] = useState<string | null>(null);
  const [isEstimated, setIsEstimated] = useState(false);
  const [hasMixedCurrencies, setHasMixedCurrencies] = useState(false);
  const [unsupportedCurrencies, setUnsupportedCurrencies] = useState<string[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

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
      // Keep the selected currency active even if saving failed.
    } finally {
      setSavingCurrency(false);
    }
  };

  useEffect(() => {
    if (!isLoaded || !preferenceLoaded) return;

    let cancelled = false;

    const fetchAnalytics = async () => {
      if (!isSignedIn) {
        if (!cancelled) setIsLoading(false);
        return;
      }

      try {
        setError(null);
        const token = await getToken?.();
        if (!token) {
          if (!cancelled) setError('Authentication required');
          return;
        }

        const res = await fetch(
          `${API_BASE_URL}/api/analytics/overview?displayCurrency=${encodeURIComponent(displayCurrency)}`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        const data = await res.json();
        if (cancelled) return;
        if (!res.ok) {
          throw new Error(data?.message || 'Failed to fetch analytics');
        }

        setOverview(data.overview ?? null);
        setCategories(Array.isArray(data.categories) ? data.categories : []);
        setTrendSeries(Array.isArray(data.trendSeries) ? data.trendSeries : []);
        setByCurrency(Array.isArray(data.byCurrency) ? data.byCurrency : []);
        setActiveCurrency(data.displayCurrency || displayCurrency);
        setRateTimestamp(data.rateTimestamp ?? null);
        setIsEstimated(Boolean(data.isEstimated));
        setHasMixedCurrencies(Boolean(data.hasMixedCurrencies));
        setUnsupportedCurrencies(
          Array.isArray(data.unsupportedCurrencies) ? data.unsupportedCurrencies : []
        );
      } catch (err) {
        if (cancelled) return;
        const message =
          err instanceof Error ? err.message : 'Failed to fetch analytics';
        setError(message);
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    };

    fetchAnalytics();
    return () => {
      cancelled = true;
    };
  }, [getToken, isLoaded, isSignedIn, preferenceLoaded, displayCurrency]);

  const maxTrend = Math.max(0, ...trendSeries.map((point) => point.amount));
  const hasTrend = trendSeries.length > 0 && (categories.length > 0 || maxTrend > 0);
  const isEmpty = !isLoading && !error && categories.length === 0 && !hasTrend && byCurrency.length === 0;
  const formattedRateDate = formatFxRateDate(rateTimestamp);

  return (
    <DashboardLayout title="Analytics" subtitle="Spend trends and category insights">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-[#2a2a2a] bg-[#0f0f0f] px-3 py-1 text-xs text-gray-300">
            Display currency: <strong className="text-white">{activeCurrency}</strong>
          </span>
          {(isEstimated || hasMixedCurrencies) && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-3 py-1 text-xs font-medium text-amber-300">
              Estimated conversion
              {formattedRateDate ? ` · FX rates ${formattedRateDate}` : ''}
            </span>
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
          className="mb-4 flex items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-200"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 text-amber-400" />
          <span>
            Unsupported currency codes excluded from normalized {activeCurrency} totals:{' '}
            <strong>{unsupportedCurrencies.join(', ')}</strong>. Native amounts are preserved below.
          </span>
        </div>
      )}

      {error && (
        <div role="alert" className="mb-6 rounded-xl border border-red-500/20 bg-red-500/10 px-4 py-3 text-sm text-red-200">
          {error}
        </div>
      )}

      <span role="status" className="sr-only">
        {isLoading && 'Loading analytics...'}
        {isEmpty && 'No analytics data yet.'}
      </span>
      {!error && (
        <MotionConfig reducedMotion="user">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-6 mb-8">
            <Card className="p-5 rounded-2xl border border-[#1a1a1a] bg-[#0f0f0f]">
              <div className="flex items-center justify-between text-sm text-gray-400">
                <span>Monthly Spend ({activeCurrency})</span>
                <TrendingUp className="w-4 h-4 text-blue-400" />
              </div>
              <div className="text-2xl font-semibold text-white mt-3">
                {isLoading ? (
                  <Skeleton className="h-8 w-28" />
                ) : overview ? (
                  formatCurrency(overview.monthlySpend, activeCurrency)
                ) : (
                  '--'
                )}
              </div>
              {isEstimated && !isLoading && (
                <p className="mt-1 text-[11px] text-amber-300/80">
                  Normalized from mixed currencies
                </p>
              )}
            </Card>
            <Card className="p-5 rounded-2xl border border-[#1a1a1a] bg-[#0f0f0f]">
              <div className="flex items-center justify-between text-sm text-gray-400">
                <span>Yearly Spend ({activeCurrency})</span>
                <BarChart3 className="w-4 h-4 text-purple-400" />
              </div>
              <div className="text-2xl font-semibold text-white mt-3">
                {isLoading ? (
                  <Skeleton className="h-8 w-28" />
                ) : overview ? (
                  formatCurrency(overview.yearlySpend, activeCurrency)
                ) : (
                  '--'
                )}
              </div>
              {isEstimated && !isLoading && (
                <p className="mt-1 text-[11px] text-amber-300/80">
                  Estimated annual total
                </p>
              )}
            </Card>
            <Card className="p-5 rounded-2xl border border-[#1a1a1a] bg-[#0f0f0f]">
              <div className="flex items-center justify-between text-sm text-gray-400">
                Active Subscriptions
                <Activity className="w-4 h-4 text-emerald-400" />
              </div>
              <div className="text-2xl font-semibold text-white mt-3">
                {isLoading ? (
                  <Skeleton className="h-8 w-12" />
                ) : (
                  overview?.activeCount ?? '--'
                )}
              </div>
            </Card>
            <Card className="p-5 rounded-2xl border border-[#1a1a1a] bg-[#0f0f0f]">
              <div className="flex items-center justify-between text-sm text-gray-400">
                Trials
                <Activity className="w-4 h-4 text-amber-400" />
              </div>
              <div className="text-2xl font-semibold text-white mt-3">
                {isLoading ? (
                  <Skeleton className="h-8 w-12" />
                ) : (
                  overview?.trialCount ?? '--'
                )}
              </div>
            </Card>
          </div>

          {!isLoading && byCurrency.length > 0 && (
            <Card className="p-5 rounded-2xl border border-[#1a1a1a] bg-[#0f0f0f] mb-6">
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-2">
                  <Coins className="w-4 h-4 text-blue-400" />
                  <h3 className="text-sm font-semibold text-white">
                    Original Totals by Native Currency
                  </h3>
                </div>
                <span className="text-xs text-gray-500">
                  Exact native amounts before conversion
                </span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                {byCurrency.map((item) => (
                  <div
                    key={item.currency}
                    className="rounded-xl border border-[#222] bg-[#141414] p-3"
                  >
                    <div className="flex items-center justify-between text-xs text-gray-400">
                      <span className="font-semibold text-white">{item.currency}</span>
                      <span>
                        {item.count} sub{item.count === 1 ? '' : 's'}
                      </span>
                    </div>
                    <div className="mt-1.5 text-base font-semibold text-white">
                      {formatCurrency(item.monthlyTotal, item.currency)}
                      <span className="text-xs font-normal text-gray-400">/mo</span>
                    </div>
                    <div className="text-xs text-gray-500">
                      {formatCurrency(item.yearlyTotal, item.currency)}/yr
                    </div>
                    {!item.isSupported && (
                      <span className="mt-1.5 inline-block rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                        Unsupported FX
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </Card>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {!isLoading && categories.length === 0 ? (
              <EmptyState
                className="flex min-h-[254px] flex-col justify-center p-6"
                icon={BarChart3}
                title="No categories yet"
                description="Add a subscription to see spending by category."
                action={
                  <Link
                    href="/subscriptions/new"
                    className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
                  >
                    Add Subscription
                  </Link>
                }
              />
            ) : (
              <Card className="p-6 rounded-2xl border border-[#1a1a1a] bg-[#0f0f0f]">
                <h3 className="text-lg font-semibold text-white mb-4">
                  Top Categories ({activeCurrency})
                </h3>
                {isLoading ? (
                  <div className="min-h-40 space-y-4" aria-hidden="true">
                    {[0, 1].map((row) => (
                      <div key={row} className="space-y-2">
                        <div className="flex justify-between">
                          <Skeleton className="h-5 w-24" />
                          <Skeleton className="h-5 w-14" />
                        </div>
                        <Skeleton className="h-2 rounded-full" />
                        <Skeleton className="h-4 w-32" />
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="min-h-40 space-y-4">
                    {categories.map((cat) => {
                      const colors = getCategoryColor(cat.category);
                      const percent = Math.min(100, Math.max(0, cat.percentage));
                      return (
                        <div key={cat.category} className="space-y-2">
                          <div className="flex items-center justify-between text-sm text-gray-300">
                            <span className="capitalize">{cat.category}</span>
                            <span className="text-gray-400">
                              {formatCurrency(cat.spend, activeCurrency)}
                            </span>
                          </div>
                          <div className="h-2 w-full rounded-full bg-[#1b1b1b] overflow-hidden">
                            <div
                              className={`h-full ${colors.bg}`}
                              style={{ width: `${percent}%` }}
                            />
                          </div>
                          <div className="text-xs text-gray-500">
                            {percent}% of monthly spend
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </Card>
            )}

            {!isLoading && !hasTrend ? (
              <EmptyState
                className="flex min-h-[254px] flex-col justify-center p-6"
                icon={TrendingUp}
                title="No spending history yet"
                description="Track subscriptions to see your monthly spending over the last six months."
              />
            ) : (
              <Card className="p-6 rounded-2xl border border-[#1a1a1a] bg-[#0f0f0f]">
                <h3 className="text-lg font-semibold text-white mb-4">
                  Spend Trend (Last 6 Months · {activeCurrency})
                </h3>
                {isLoading ? (
                  <div aria-hidden="true" className="flex h-40 items-end gap-4">
                    {['h-12', 'h-20', 'h-16', 'h-24', 'h-20', 'h-28'].map((height, index) => (
                      <div key={index} className="flex flex-1 flex-col gap-2">
                        <Skeleton className={height} />
                        <Skeleton className="h-4" />
                        <Skeleton className="h-4" />
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="flex items-end gap-4 h-40">
                    {trendSeries.map((point) => {
                      const height = maxTrend
                        ? Math.round((point.amount / maxTrend) * 120)
                        : 8;
                      return (
                        <div key={point.month} className="flex flex-col items-center gap-2 flex-1">
                          <div
                            className="w-full rounded-lg bg-gradient-to-t from-blue-500/40 to-purple-500/40"
                            style={{ height: `${Math.max(height, 8)}px` }}
                          />
                          <div className="text-xs text-gray-400">{point.month}</div>
                          <div className="text-[11px] text-gray-500">
                            {formatCurrency(point.amount, activeCurrency)}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </Card>
            )}
          </div>
        </MotionConfig>
      )}
    </DashboardLayout>
  );
}
