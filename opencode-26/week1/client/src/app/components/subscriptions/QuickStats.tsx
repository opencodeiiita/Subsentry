'use client';

import { Subscription } from '@/lib/api';
import { formatCurrency, formatRateDate, isUrgentRenewal, getDaysUntilRenewal } from '@/lib/utils';
import { useAuth } from '@clerk/nextjs';
import { DollarSign, CreditCard, AlertTriangle, Clock } from 'lucide-react';
import { motion } from 'framer-motion';
import { SpotlightCard, AnimatedCounter } from '@/components/ui/aceternity';
import { useEffect, useState } from 'react';

const API_BASE_URL =
  process.env.NEXT_PUBLIC_API_URL || 'http://localhost:5000';

interface QuickStatsProps {
  subscriptions: Subscription[];
  displayCurrency: string;
}

type QuickAnalytics = {
  overview?: {
    monthlySpend?: number;
    yearlySpend?: number;
  };
  displayCurrency?: string;
  rateTimestamp?: string | null;
  isEstimated?: boolean;
  hasMixedCurrencies?: boolean;
  unsupportedCurrencies?: string[];
  conversion?: {
    displayCurrency?: string;
    rateTimestamp?: string | null;
    isEstimated?: boolean;
    hasMixedCurrencies?: boolean;
    unsupportedCurrencies?: string[];
  };
};

export default function QuickStats({ subscriptions, displayCurrency }: QuickStatsProps) {
  const { getToken } = useAuth();
  const [analytics, setAnalytics] = useState<QuickAnalytics | null>(null);
  const activeSubscriptions = subscriptions.filter(s => s.status === 'active');

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;

    const fetchAnalytics = async () => {
      try {
        const token = await getToken?.();
        if (!token || signal.aborted) return;
        const res = await fetch(
          `${API_BASE_URL}/api/analytics/overview?displayCurrency=${encodeURIComponent(displayCurrency)}`,
          {
            headers: { Authorization: `Bearer ${token}` },
            signal,
          }
        );
        if (!res.ok || signal.aborted) return;
        const data: QuickAnalytics = await res.json();
        if (!signal.aborted) setAnalytics(data);
      } catch (err) {
        if (!signal.aborted) {
          console.error('Failed to fetch analytics stats', err);
        }
      }
    };

    void fetchAnalytics();
    return () => controller.abort();
  }, [getToken, displayCurrency, subscriptions]);

  const activeDisplayCurrency =
    analytics?.conversion?.displayCurrency ??
    analytics?.displayCurrency ??
    displayCurrency;
  const hasMixedCurrencies = Boolean(
    analytics?.conversion?.hasMixedCurrencies ?? analytics?.hasMixedCurrencies
  );
  const isEstimated = Boolean(
    analytics?.conversion?.isEstimated ?? analytics?.isEstimated
  );
  const rateTimestamp =
    analytics?.conversion?.rateTimestamp ?? analytics?.rateTimestamp ?? null;
  const rateDate = formatRateDate(rateTimestamp);
  const unsupportedCurrencies = Array.isArray(
    analytics?.conversion?.unsupportedCurrencies
  )
    ? analytics.conversion?.unsupportedCurrencies ?? []
    : Array.isArray(analytics?.unsupportedCurrencies)
      ? analytics.unsupportedCurrencies
      : [];

  // Fallback only sums matching-currency subscriptions; the backend provides
  // normalized totals for mixed currencies.
  const fallbackMonthlyTotal = activeSubscriptions.reduce((sum, sub) => {
    if ((sub.currency || 'USD').toUpperCase() !== activeDisplayCurrency.toUpperCase()) {
      return sum;
    }
    if (sub.billingCycle === 'monthly') return sum + sub.amount;
    if (sub.billingCycle === 'yearly') return sum + sub.amount / 12;
    if (sub.billingCycle === 'weekly') return sum + sub.amount * 4.33;
    return sum + sub.amount;
  }, 0);

  const monthlyTotal = analytics?.overview?.monthlySpend ?? fallbackMonthlyTotal;
  const yearlyTotal = analytics?.overview?.yearlySpend ?? monthlyTotal * 12;

  const urgentRenewals = subscriptions.filter(s => 
    s.status === 'active' && isUrgentRenewal(s.renewalDate)
  ).length;

  const trialsEnding = subscriptions.filter(s => 
    s.isTrial && s.trialEndsAt && getDaysUntilRenewal(s.trialEndsAt) <= 7
  ).length;

  const stats = [
    {
      label: `Monthly Spend (${activeDisplayCurrency})`,
      value: monthlyTotal,
      displayValue: formatCurrency(monthlyTotal, activeDisplayCurrency),
      icon: DollarSign,
      iconBg: 'bg-blue-500/20',
      iconColor: 'text-blue-400',
      spotlightColor: 'rgba(59, 130, 246, 0.15)',
      change: `${formatCurrency(yearlyTotal, activeDisplayCurrency)}/year`,
      isMonetary: true,
    },
    {
      label: 'Active Subscriptions',
      value: activeSubscriptions.length,
      displayValue: activeSubscriptions.length.toString(),
      icon: CreditCard,
      iconBg: 'bg-emerald-500/20',
      iconColor: 'text-emerald-400',
      spotlightColor: 'rgba(16, 185, 129, 0.15)',
      change: `${subscriptions.length} total`,
      isMonetary: false,
    },
    {
      label: 'Urgent Renewals',
      value: urgentRenewals,
      displayValue: urgentRenewals.toString(),
      icon: AlertTriangle,
      iconBg: urgentRenewals > 0 ? 'bg-amber-500/20' : 'bg-gray-500/20',
      iconColor: urgentRenewals > 0 ? 'text-amber-400' : 'text-gray-400',
      spotlightColor: urgentRenewals > 0 ? 'rgba(245, 158, 11, 0.15)' : 'rgba(107, 114, 128, 0.1)',
      change: 'Next 3 days',
      highlight: urgentRenewals > 0,
      isMonetary: false,
    },
    {
      label: 'Trials Ending',
      value: trialsEnding,
      displayValue: trialsEnding.toString(),
      icon: Clock,
      iconBg: trialsEnding > 0 ? 'bg-purple-500/20' : 'bg-gray-500/20',
      iconColor: trialsEnding > 0 ? 'text-purple-400' : 'text-gray-400',
      spotlightColor: trialsEnding > 0 ? 'rgba(168, 85, 247, 0.15)' : 'rgba(107, 114, 128, 0.1)',
      change: 'Within 7 days',
      highlight: trialsEnding > 0,
      isMonetary: false,
    },
  ];

  return (
    <div className="space-y-3">
      {(hasMixedCurrencies || unsupportedCurrencies.length > 0) && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-gray-400">
          {hasMixedCurrencies && isEstimated && (
            <span className="inline-flex items-center rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 font-medium text-amber-300">
              Estimated conversion
            </span>
          )}
          {hasMixedCurrencies && (
            <span>
              Converted to {activeDisplayCurrency}
              {rateDate ? ` · Rates as of ${rateDate}` : ''}
            </span>
          )}
          {unsupportedCurrencies.length > 0 && (
            <span className="text-amber-300">
              Excluded unsupported currencies: {unsupportedCurrencies.join(', ')}
            </span>
          )}
        </div>
      )}
      <div className="grid grid-cols-2 md:grid-cols-2 lg:grid-cols-4 gap-4">
        {stats.map((stat, index) => {
          const Icon = stat.icon;
          return (
            <SpotlightCard
              key={stat.label}
              spotlightColor={stat.spotlightColor}
              className="p-4"
            >
              <motion.div
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: index * 0.1 }}
              >
                <div className="flex items-center justify-between mb-3">
                  <span className="text-xs font-medium text-gray-400 uppercase tracking-wider">
                    {stat.label}
                  </span>
                  <motion.div
                    whileHover={{ scale: 1.1, rotate: 5 }}
                    className={`w-8 h-8 rounded-lg ${stat.iconBg} flex items-center justify-center`}
                  >
                    <Icon className={`w-4 h-4 ${stat.iconColor}`} />
                  </motion.div>
                </div>
                <div className="text-2xl font-bold text-white mb-1">
                  {stat.isMonetary ? (
                    <span>{stat.displayValue}</span>
                  ) : (
                    <AnimatedCounter value={stat.value} duration={0.8} />
                  )}
                </div>
                <div className={`text-xs ${stat.highlight ? stat.iconColor : 'text-gray-400'}`}>
                  {stat.change}
                </div>
              </motion.div>
            </SpotlightCard>
          );
        })}
      </div>
    </div>
  );
}
