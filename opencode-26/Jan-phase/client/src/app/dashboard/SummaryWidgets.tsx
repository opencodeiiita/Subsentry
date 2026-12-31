'use client';

import { Card } from '@/components/ui/card';
import { Test-Path package-lock.json Subscription } from '@/lib/api';
import { convertCurrency, formatCurrency, isSupportedCurrency } from '@/lib/utils';
import { Calendar, CreditCard, TrendingUp, Zap } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

interface SummaryWidgetsProps {
  subscriptions: Subscription[];
  displayCurrency: string;
  analytics?: {
    monthlySpend?: number;
    yearlySpend?: number;
    activeCount?: number;
    trialCount?: number;
    displayCurrency?: string;
  };
  rates?: Record<string, number>;
}

// CountUp hook
function useCountUp(target: number, duration = 1000) {
  const [value, setValue] = useState(0);

  useEffect(() => {
    let startTime: number | null = null;

    function animate(ts: number) {
      if (!startTime) startTime = ts;
      const progress = Math.min((ts - startTime) / duration, 1);

      setValue(Math.floor(target * progress));

      if (progress < 1) {
        requestAnimationFrame(animate);
      } else {
        setValue(target);
      }
    }

    requestAnimationFrame(animate);
  }, [target, duration]);

  return value;
}

const SummaryWidgets = ({ subscriptions, displayCurrency, analytics, rates }: SummaryWidgetsProps) => {
  const metrics = useMemo(() => {
    const activeSubscriptions = subscriptions.filter((s) => s.status === 'active');
    const monthlySpend = activeSubscriptions.reduce((sum, sub) => {
      const nativeCurrency = sub.currency || 'USD';
      if (!isSupportedCurrency(nativeCurrency)) return sum;
      const amountInDisplay = convertCurrency(
        sub.amount,
        sub.currency || 'USD',
        displayCurrency,
        rates
      );
      if (sub.billingCycle === 'monthly') return sum + amountInDisplay;
      if (sub.billingCycle === 'yearly') return sum + amountInDisplay / 12;
      if (sub.billingCycle === 'weekly') return sum + amountInDisplay * 4;
      return sum + amountInDisplay;
    }, 0);

    const yearlySpend = monthlySpend * 12;
    const activeCount = activeSubscriptions.length;
    const trialCount = subscriptions.filter((s) => s.isTrial).length;

    return { monthlySpend, yearlySpend, activeCount, trialCount };
  }, [subscriptions, displayCurrency, rates]);

  const analyticsCurrency = analytics?.displayCurrency || 'USD';
  const monthlySpend = analytics?.monthlySpend !== undefined
    ? (analyticsCurrency === displayCurrency
        ? analytics.monthlySpend
        : convertCurrency(analytics.monthlySpend, analyticsCurrency, displayCurrency, rates))
    : metrics.monthlySpend;
  const yearlySpend = analytics?.yearlySpend !== undefined
    ? (analyticsCurrency === displayCurrency
        ? analytics.yearlySpend
        : convertCurrency(analytics.yearlySpend, analyticsCurrency, displayCurrency, rates))
    : metrics.yearlySpend;
  const activeCount = analytics?.activeCount ?? metrics.activeCount;
  const trialCount = analytics?.trialCount ?? metrics.trialCount;

  const animatedMonthly = useCountUp(Math.round(monthlySpend));
  const animatedYearly = useCountUp(Math.round(yearlySpend));
  const animatedActive = useCountUp(activeCount);
  const animatedTrial = useCountUp(trialCount);

  const formatTotal = (value: number) =>
    analytics ? formatCurrency(value, analytics.displayCurrency) : '--';

  const widgetData: Array<{
    label: string;
    value: string | number | null;
    subLabel?: string | null;
    icon: React.ReactNode;
    highlight: boolean;
    bg: string;
    ring: string;
  }> = [
    {
      label: 'Monthly Spend',
      value: formatTotal(animatedMonthly),
      icon: <TrendingUp className="w-6 h-6 text-blue-400" />,
      highlight: true,
      bg: 'bg-gradient-to-br from-[#101c2c] to-[#0a0f1a]',
      ring: 'ring-2 ring-blue-500/40 shadow-blue-500/20',
    },
    {
      label: 'Yearly Spend',
      value: formatTotal(animatedYearly),
      icon: <Calendar className="w-6 h-6 text-purple-400" />,
      highlight: false,
      bg: 'bg-gradient-to-br from-[#1a102c] to-[#120a1a]',
      ring: 'ring-1 ring-purple-900/30',
    },
    {
      label: 'Active Subscriptions',
      value: animatedActive,
      subLabel: null,
      icon: <CreditCard className="w-6 h-6 text-green-400" />,
      highlight: false,
      bg: 'bg-gradient-to-br from-[#102c1a] to-[#0a1a12]',
      ring: 'ring-1 ring-green-900/30',
    },
    {
      label: 'Trials Count',
      value: animatedTrial,
      subLabel: null,
      icon: <Zap className="w-6 h-6 text-yellow-400" />,
      highlight: false,
      bg: 'bg-gradient-to-br from-[#2c2410] to-[#1a150a]',
      ring: 'ring-1 ring-yellow-900/30',
    },
  ];

  return (
    <div className="grid grid-cols-2 md:grid-cols-4 gap-6 mb-8">
      {widgetData.map((w) => (
        <Card
          key={w.label}
          className={`relative flex flex-col items-center justify-center h-32 p-6 rounded-2xl border border-[#232323] shadow-lg ${w.bg} ${w.ring}
          transition-all duration-200
          ${
            w.highlight ? 'scale-[1.05]' : 'hover:scale-[1.02] hover:shadow-xl'
          }`}
        >
          <div className="absolute top-4 right-4 opacity-25">{w.icon}</div>

          <span className="text-xs uppercase tracking-wide text-gray-400">
            {w.label}
          </span>

          {w.value !== null ? (
            <span className="text-3xl font-bold text-white mt-1">
              {w.value}
            </span>
          ) : (
            <span className="w-20 h-8 bg-gray-800/40 rounded animate-pulse mt-1" />
          )}

          {w.subLabel && (
            <span className="text-[11px] text-gray-400 mt-1">{w.subLabel}</span>
          )}
        </Card>
      ))}
    </div>
  );
};

export default SummaryWidgets;
