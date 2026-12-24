import { clsx, type ClassValue } from 'clsx';
import { Pencil, Mail, Download, ClipboardList } from 'lucide-react';
import React from 'react';

export function cn(...inputs: ClassValue[]) {
  return clsx(inputs);
}

export const FX_RATE_TIMESTAMP = '2026-12-23T00:00:00.000Z';

const DEFAULT_EXCHANGE_RATES: Record<string, number> = {
  USD: 1,
  INR: 83,
  EUR: 0.92,
  GBP: 0.78,
  CAD: 1.38,
  AUD: 1.54,
  JPY: 155,
  SGD: 1.34,
};

export const CURRENCY_OPTIONS = [
  { value: 'USD', label: 'USD ($)' },
  { value: 'INR', label: 'INR (₹)' },
  { value: 'EUR', label: 'EUR (€)' },
  { value: 'GBP', label: 'GBP (£)' },
  { value: 'CAD', label: 'CAD (C$)' },
  { value: 'AUD', label: 'AUD (A$)' },
  { value: 'JPY', label: 'JPY (¥)' },
  { value: 'SGD', label: 'SGD (S$)' },
];

export function normalizeCurrencyCode(
  currency: string | undefined | null,
  rates: Record<string, number> = DEFAULT_EXCHANGE_RATES
): { code: string; isSupported: boolean } {
  const code = typeof currency === 'string' && currency.trim()
    ? currency.trim().toUpperCase()
    : 'USD';
  const isSupported =
    Object.prototype.hasOwnProperty.call(rates, code) && rates[code] > 0;
  return { code, isSupported };
}

export function formatCurrency(amount: number, currency: string = 'USD'): string {
  const safeAmount = Number.isFinite(Number(amount)) ? Number(amount) : 0;
  const code = typeof currency === 'string' && currency.trim()
    ? currency.trim().toUpperCase()
    : 'USD';

  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: code,
    }).format(safeAmount);
  } catch {
    return `${code} ${safeAmount.toFixed(2)}`;
  }
}

export function convertCurrencyWithMeta(
  amount: number,
  fromCurrency: string = 'USD',
  toCurrency: string = 'USD',
  rates: Record<string, number> = DEFAULT_EXCHANGE_RATES
): {
  amount: number;
  converted: boolean;
  isSupported: boolean;
  fromCurrency: string;
  toCurrency: string;
  warning: string | null;
} {
  const safeAmount = Number.isFinite(Number(amount)) ? Number(amount) : 0;
  const from = normalizeCurrencyCode(fromCurrency, rates);
  const to = normalizeCurrencyCode(toCurrency, rates);

  if (from.code === to.code && from.isSupported && to.isSupported) {
    return {
      amount: safeAmount,
      converted: false,
      isSupported: true,
      fromCurrency: from.code,
      toCurrency: to.code,
      warning: null,
    };
  }

  if (!from.isSupported || !to.isSupported) {
    const missing = !from.isSupported ? from.code : to.code;
    return {
      amount: safeAmount,
      converted: false,
      isSupported: false,
      fromCurrency: from.code,
      toCurrency: to.code,
      warning: `Unsupported currency: ${missing}`,
    };
  }

  const usdAmount = safeAmount / rates[from.code];
  return {
    amount: usdAmount * rates[to.code],
    converted: true,
    isSupported: true,
    fromCurrency: from.code,
    toCurrency: to.code,
    warning: null,
  };
}

export function convertCurrency(
  amount: number,
  fromCurrency: string = 'USD',
  toCurrency: string = 'USD',
  rates?: Record<string, number>
): number {
  return convertCurrencyWithMeta(amount, fromCurrency, toCurrency, rates).amount;
}

export function formatRateDate(isoDate?: string | null): string {
  if (!isoDate) return 'Unknown date';
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) return 'Unknown date';
  return parsed.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

export function formatDate(date: string | Date): string {
  return new Date(date).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export function getDaysUntilRenewal(renewalDate: string | Date): number {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const renewal = new Date(renewalDate);
  renewal.setHours(0, 0, 0, 0);
  const diffTime = renewal.getTime() - today.getTime();
  return Math.ceil(diffTime / (1000 * 60 * 60 * 24));
}

export function isUrgentRenewal(renewalDate: string | Date): boolean {
  const daysUntil = getDaysUntilRenewal(renewalDate);
  return daysUntil >= 0 && daysUntil <= 3;
}

export function getCategoryColor(category: string): { bg: string; text: string } {
  const colors: Record<string, { bg: string; text: string }> = {
    entertainment: { bg: 'bg-purple-500/20', text: 'text-purple-400' },
    music: { bg: 'bg-pink-500/20', text: 'text-pink-400' },
    education: { bg: 'bg-blue-500/20', text: 'text-blue-400' },
    productivity: { bg: 'bg-green-500/20', text: 'text-green-400' },
    finance: { bg: 'bg-yellow-500/20', text: 'text-yellow-400' },
    health: { bg: 'bg-red-500/20', text: 'text-red-400' },
    other: { bg: 'bg-gray-500/20', text: 'text-gray-400' },
  };
  return colors[category] || colors.other;
}

export function getStatusColor(status: string): { bg: string; text: string } {
  const colors: Record<string, { bg: string; text: string }> = {
    active: { bg: 'bg-emerald-500/20', text: 'text-emerald-400' },
    paused: { bg: 'bg-amber-500/20', text: 'text-amber-400' },
    cancelled: { bg: 'bg-red-500/20', text: 'text-red-400' },
  };
  return colors[status] || colors.active;
}

export function getBillingCycleLabel(cycle: string): string {
  const labels: Record<string, string> = {
    monthly: 'Monthly',
    yearly: 'Yearly',
    weekly: 'Weekly',
    custom: 'Custom',
  };
  return labels[cycle] || cycle;
}

export function getSourceIcon(source: string): React.ReactNode {
  const iconClass = 'w-3.5 h-3.5 text-gray-500';
  const icons: Record<string, React.ReactNode> = {
    manual: React.createElement(Pencil, { className: iconClass }),
    gmail: React.createElement(Mail, { className: iconClass }),
    imported: React.createElement(Download, { className: iconClass }),
  };
  return icons[source] || React.createElement(ClipboardList, { className: iconClass });
}
