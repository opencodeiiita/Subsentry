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
import { Activity, BarChart3, TrendingUp } from 'lucide-react';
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

type CurrencyBreakdown = {
  currency: string;
  monthlyTotal: number;
  yearlyTotal: number;
  count: number;
};

type ConversionMeta = {
  displayCurrency: string;
  rateTimestamp: string | null;
  isEstimated: boolean;
  hasMixedCurrencies: boolean;
  unsupportedCurrencies: string[];
};

type AnalyticsResponse = {
  overview?: Overview;
  categories?: CategoryBreakdown[];
  trendSeries?: TrendPoint[];
  byCurrency?: CurrencyBreakdown[];
  displayCurrency?: string;
  rateTimestamp?: string | null;
  isEstimated?: boolean;
  hasMixedCurrencies?: boolean;
  unsupportedCurrencies?: string[];
  conversion?: Partial<ConversionMeta>;
};

export default function AnalyticsPage() {
  const { getToken } = useAuth();
  const [overview, setOverview] = useState<Overview | null>(null);
  const [categories, setCategories] = useState<CategoryBreakdown[]>([]);
  const [trendSeries, setTrendSeries] = useState<TrendPoint[]>([]);
  const [byCurrency, setByCurrency] = useState<CurrencyBreakdown[]>([]);
  const [conversionMeta, setConversionMeta] =
    useState<ConversionMeta | null>(null);
  const [displayCurrency, setDisplayCurrency] = useState('USD');
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;

    const fetchAnalytics = async () => {
      setError(null);
      setIsLoading(true);
      try {
        const token = await getToken?.();
        if (signal.aborted) return;
        if (!token) {
          setError('Authentication required');
          return;
        }

        const res = await fetch(
          `${API_BASE_URL}/api/analytics/overview?displayCurrency=${encodeURIComponent(displayCurrency)}`,
          {
            headers: { Authorization: `Bearer ${token}` },
            signal,
          }
        );
        const data: AnalyticsResponse = await res.json();
        if (signal.aborted) return;
        if (!res.ok) {
          throw new Error(
            (data as { message?: string })?.message ||
              'Failed to fetch analytics'
          );
        }

        setOverview(data.overview ?? null);
        setCategories(Array.isArray(data.categories) ? data.categories : []);
        setTrendSeries(
          Array.isArray(data.trendSeries) ? data.trendSeries : []
        );
        setByCurrency(Array.isArray(data.byCurrency) ? data.byCurrency : []);

        const conversion = data.conversion ?? {};
        setConversionMeta({
          displayCurrency:
            conversion.displayCurrency ??
            data.displayCurrency ??
            displayCurrency,
          rateTimestamp:
            conversion.rateTimestamp ?? data.rateTimestamp ?? null,
          isEstimated: Boolean(
            conversion.isEstimated ?? data.isEstimated
          ),
          hasMixedCurrencies: Boolean(
            conversion.hasMixedCurrencies ?? data.hasMixedCurrencies
          ),
          unsupportedCurrencies: Array.isArray(
            conversion.unsupportedCurrencies
          )
            ? conversion.unsupportedCurrencies
            : Array.isArray(data.unsupportedCurrencies)
              ? data.unsupportedCurrencies
              : [],
        });
      } catch (err) {
        if (signal.aborted) return;
        const message =
          err instanceof Error ? err.message : 'Failed to fetch analytics';
        setError(message);
      } finally {
        if (!signal.aborted) setIsLoading(false);
      }
    };

    fetchAnalytics();
    return () => controller.abort();
  }, [getToken, displayCurrency]);

  const activeDisplayCurrency =
    conversionMeta?.displayCurrency ?? displayCurrency;
  const rateDate = formatRateDate(conversionMeta?.rateTimestamp);
  const hasConvertedCurrencies =
    Boolean(conversionMeta?.hasMixedCurrencies) ||
    byCurrency.some(
      (item) =>
        item.currency.toUpperCase() !== activeDisplayCurrency.toUpperCase()
    );

  const maxTrend = useMemo(() => {
    return trendSeries.reduce((max, point) => Math.max(max, point.amount), 0);
  }, [trendSeries]);

  // The API returns six zero-valued months even when there are no subscriptions.
  const hasTrend = trendSeries.length > 0 && (categories.length > 0 || maxTrend > 0);

  const isEmpty = !isLoading && !error && categories.length === 0 && !hasTrend;

  return (
    <DashboardLayout title="Analytics" subtitle="Spend trends and category insights">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-end gap-3 mb-4">
        {hasConvertedCurrencies && conversionMeta && (
          <div className="flex flex-wrap items-center gap-2 text-xs text-gray-400">
            {conversionMeta.isEstimated && (
              <span className="inline-flex items-center rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 font-medium text-amber-300">
                Estimated conversion
              </span>
            )}
            <span>
              Converted to {activeDisplayCurrency}
              {rateDate ? ` · Rates as of ${rateDate}` : ''}
            </span>
          </div>
        )}
        <div className="flex items-center gap-2">
          <label
            htmlFor="analytics-display-currency"
            className="text-sm text-gray-400"
          >
            Display currency
          </label>
          <select
            id="analytics-display-currency"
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
      </div>

      <div className="mb-4 text-sm text-gray-500">
        Showing totals in{' '}
        <span className="font-medium text-gray-300">
          {activeDisplayCurrency}
        </span>
        {conversionMeta?.unsupportedCurrencies.length ? (
          <span className="ml-2 text-amber-300">
            · Excluded unsupported currencies:{' '}
            {conversionMeta.unsupportedCurrencies.join(', ')}
          </span>
        ) : null}
      </div>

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
                Monthly Spend ({activeDisplayCurrency})
                <TrendingUp className="w-4 h-4 text-blue-400" />
              </div>
              <div className="text-2xl font-semibold text-white mt-3">
                {isLoading ? (
                  <Skeleton className="h-8 w-28" />
                ) : overview ? (
                  formatCurrency(
                    overview.monthlySpend ?? 0,
                    activeDisplayCurrency
                  )
                ) : (
                  '--'
                )}
              </div>
            </Card>
            <Card className="p-5 rounded-2xl border border-[#1a1a1a] bg-[#0f0f0f]">
              <div className="flex items-center justify-between text-sm text-gray-400">
                Yearly Spend ({activeDisplayCurrency})
                <BarChart3 className="w-4 h-4 text-purple-400" />
              </div>
              <div className="text-2xl font-semibold text-white mt-3">
                {isLoading ? (
                  <Skeleton className="h-8 w-28" />
                ) : overview ? (
                  formatCurrency(
                    overview.yearlySpend ?? 0,
                    activeDisplayCurrency
                  )
                ) : (
                  '--'
                )}
              </div>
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
                  Top Categories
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
                              {formatCurrency(
                                cat.spend,
                                activeDisplayCurrency
                              )}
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
                  Spend Trend (Last 6 Months)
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
                            {formatCurrency(
                              point.amount,
                              activeDisplayCurrency
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </Card>
            )}
          </div>

          {(isLoading || byCurrency.length > 0) && (
            <Card className="mt-6 p-6 rounded-2xl border border-[#1a1a1a] bg-[#0f0f0f]">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
                <h3 className="text-lg font-semibold text-white">
                  Original Currency Breakdown
                </h3>
                <span className="text-xs text-gray-500">
                  Raw, unconverted totals
                </span>
              </div>
              {isLoading ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4" aria-hidden="true">
                  {[0, 1, 2, 3].map((index) => (
                    <Skeleton key={index} className="h-24 rounded-xl" />
                  ))}
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                  {byCurrency.map((item) => (
                    <div
                      key={item.currency}
                      className="rounded-xl border border-[#1a1a1a] bg-[#141414] p-4"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-semibold text-white">
                          {item.currency}
                        </span>
                        <span className="text-xs text-gray-500">
                          {item.count}{' '}
                          {item.count === 1 ? 'subscription' : 'subscriptions'}
                        </span>
                      </div>
                      <div className="mt-2 text-sm text-gray-300">
                        {formatCurrency(item.monthlyTotal, item.currency)}
                        <span className="text-gray-500">/mo</span>
                      </div>
                      <div className="text-xs text-gray-500">
                        {formatCurrency(item.yearlyTotal, item.currency)}/yr
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          )}
        </MotionConfig>
      )}
    </DashboardLayout>
  );
}
