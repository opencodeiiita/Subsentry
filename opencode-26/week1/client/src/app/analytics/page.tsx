'use client';

import { Card } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Skeleton } from '@/components/ui/skeleton';
import {
  CURRENCY_OPTIONS,
  formatCurrency,
  formatRateDate,
  getCategoryColor,
} from '@/lib/utils';
import { useAuth } from '@clerk/nextjs';
import { MotionConfig } from 'framer-motion';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Coins,
  Info,
  TrendingUp,
} from 'lucide-react';
import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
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
  const { getToken } = useAuth();
  const [overview, setOverview] = useState<Overview | null>(null);
  const [byCurrency, setByCurrency] = useState<CurrencyBreakdown[]>([]);
  const [categories, setCategories] = useState<CategoryBreakdown[]>([]);
  const [trendSeries, setTrendSeries] = useState<TrendPoint[]>([]);
  const [unsupportedCurrencies, setUnsupportedCurrencies] = useState<string[]>([]);
  const [displayCurrency, setDisplayCurrency] = useState('USD');
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let isCancelled = false;

    const fetchAnalytics = async () => {
      setError(null);
      setIsLoading(true);
      try {
        const token = await getToken?.();
        if (!token) {
          if (!isCancelled) setError('Authentication required');
          return;
        }

        const res = await fetch(
          `${API_BASE_URL}/api/analytics/overview?displayCurrency=${encodeURIComponent(displayCurrency)}`,
          {
            headers: { Authorization: `Bearer ${token}` },
          }
        );
        const data = await res.json();
        if (!res.ok) {
          throw new Error(data?.message || 'Failed to fetch analytics');
        }

        if (!isCancelled) {
          setOverview(
            data.overview
              ? {
                  ...data.overview,
                  displayCurrency: data.displayCurrency,
                  isEstimated: data.isEstimated,
                  hasMixedCurrencies: data.hasMixedCurrencies,
                  rateTimestamp: data.rateTimestamp,
                  rateSource: data.rateSource,
                  unsupportedCount: data.unsupportedCount,
                  unsupportedCurrencies: data.unsupportedCurrencies,
                }
              : null
          );
          setByCurrency(Array.isArray(data.byCurrency) ? data.byCurrency : []);
          setCategories(Array.isArray(data.categories) ? data.categories : []);
          setTrendSeries(Array.isArray(data.trendSeries) ? data.trendSeries : []);
          setUnsupportedCurrencies(
            Array.isArray(data.unsupportedCurrencies)
              ? data.unsupportedCurrencies
              : []
          );
        }
      } catch (err) {
        if (!isCancelled) {
          const message =
            err instanceof Error ? err.message : 'Failed to fetch analytics';
          setError(message);
        }
      } finally {
        if (!isCancelled) {
          setIsLoading(false);
        }
      }
    };

    fetchAnalytics();
    return () => {
      isCancelled = true;
    };
  }, [getToken, displayCurrency]);

  const activeCurrency = overview?.displayCurrency || displayCurrency;
  const formattedRateDate = formatRateDate(overview?.rateTimestamp);

  const maxTrend = useMemo(() => {
    return trendSeries.reduce((max, point) => Math.max(max, point.amount), 0);
  }, [trendSeries]);

  // The API returns six zero-valued months even when there are no subscriptions.
  const hasTrend = trendSeries.length > 0 && (categories.length > 0 || maxTrend > 0);

  const isEmpty = !isLoading && !error && categories.length === 0 && !hasTrend && byCurrency.length === 0;

  return (
    <DashboardLayout title="Analytics" subtitle="Spend trends and category insights">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-[#2a2a2a] bg-[#0f0f0f] px-3 py-1 text-xs font-medium text-gray-300">
            <Coins className="w-3.5 h-3.5 text-blue-400" />
            Target currency: {activeCurrency}
          </span>
          {!isLoading && overview?.isEstimated && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-3 py-1 text-xs font-medium text-amber-300">
              <Info className="w-3.5 h-3.5" />
              Estimated conversion
              {formattedRateDate ? ` · Rates as of ${formattedRateDate}` : ''}
            </span>
          )}
          {!isLoading && overview && !overview.isEstimated && byCurrency.length > 0 && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-1 text-xs font-medium text-emerald-300">
              Native {activeCurrency} totals
            </span>
          )}
        </div>

        <select
          aria-label="Display currency"
          value={displayCurrency}
          onChange={(e) => setDisplayCurrency(e.target.value)}
          className="appearance-none px-3 py-2 text-sm rounded-lg border border-[#2a2a2a] bg-[#0f0f0f] text-gray-300 outline-none cursor-pointer hover:border-[#3a3a3a] transition-colors"
        >
          {CURRENCY_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>

      {!isLoading && unsupportedCurrencies.length > 0 && (
        <div
          role="status"
          className="mb-6 flex items-start gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-200"
        >
          <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0 text-amber-400" />
          <span>
            Unsupported currency code
            {unsupportedCurrencies.length > 1 ? 's' : ''} ({unsupportedCurrencies.join(', ')})
            {' '}could not be converted to {activeCurrency} and {unsupportedCurrencies.length > 1 ? 'were' : 'was'} excluded from normalized totals. Original amounts are preserved below.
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
                Monthly Spend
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
              {!isLoading && overview && (
                <div className="text-xs text-gray-500 mt-1">
                  {overview.isEstimated
                    ? `Estimated in ${activeCurrency}`
                    : `Native ${activeCurrency}`}
                </div>
              )}
            </Card>
            <Card className="p-5 rounded-2xl border border-[#1a1a1a] bg-[#0f0f0f]">
              <div className="flex items-center justify-between text-sm text-gray-400">
                Yearly Spend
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
              {!isLoading && overview && (
                <div className="text-xs text-gray-500 mt-1">
                  {overview.isEstimated
                    ? `Estimated in ${activeCurrency}`
                    : `Native ${activeCurrency}`}
                </div>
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
            <Card className="p-6 rounded-2xl border border-[#1a1a1a] bg-[#0f0f0f] mb-8">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
                <div>
                  <h3 className="text-lg font-semibold text-white">
                    Native Currency Breakdown
                  </h3>
                  <p className="text-xs text-gray-500 mt-0.5">
                    Original un-converted subscription totals grouped by billing currency
                  </p>
                </div>
                <span className="text-xs text-gray-400">
                  {byCurrency.length} currenc{byCurrency.length === 1 ? 'y' : 'ies'}
                </span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                {byCurrency.map((entry) => (
                  <div
                    key={entry.currency}
                    className="rounded-xl border border-[#222222] bg-[#141414] p-4"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-semibold text-white">
                        {entry.currency}
                      </span>
                      {entry.isSupported === false ? (
                        <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[11px] font-medium text-amber-300">
                          Unsupported FX
                        </span>
                      ) : (
                        <span className="text-xs text-gray-500">
                          {entry.count} sub{entry.count === 1 ? '' : 's'}
                        </span>
                      )}
                    </div>
                    <div className="text-lg font-semibold text-white mt-2">
                      {formatCurrency(entry.monthlyTotal, entry.currency)}
                      <span className="text-xs font-normal text-gray-500">/mo</span>
                    </div>
                    <div className="text-xs text-gray-400 mt-1">
                      {formatCurrency(entry.yearlyTotal, entry.currency)}/yr
                    </div>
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
