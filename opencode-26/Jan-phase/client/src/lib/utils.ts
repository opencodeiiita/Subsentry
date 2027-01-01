import { clsx, type ClassValue } from 'clsx';
import { Pencil, Mail, Download, ClipboardList } from 'lucide-react';
import React from 'react';

export function cn(...inputs: ClassValue[]) {
  return clsx(inputs);
}

export const DEFAULT_FX_RATE_TIMESTAMP = '2026-12-01T00:00:00.000Z';

export const DEFAULT_FX_RATES: Record<string, number> = {
  USD: 1,
  INR: 83,
  EUR: 0.92,
  GBP: 0.78,
  JPY: 150,
  CAD: 1.38,
  AUD: 1.53,
  SGD: 1.34,
  CHF: 0.88,
  CNY: 7.25,
  HKD: 7.8,
  NZD: 1.68,
  SEK: 10.6,
  NOK: 10.9,
  DKK: 6.86,
  AED: 3.6725,
  SAR: 3.75,
  KRW: 1390,
  BRL: 5.8,
  MXN: 20.1,
};

export function formatCurrency(amount: number, currency: string = 'USD'): string {
  const safeAmount = Number.isFinite(amount) ? amount : 0;
  const code = (currency || 'USD').trim().toUpperCase() || 'USD';
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: code,
    }).format(safeAmount);
  } catch {
    return `${safeAmount.toFixed(2)} ${code}`;
  }
}

export const CURRENCY_OPTIONS = [
  { value: 'USD', label: '$' },
  { value: 'INR', label: '₹' },
  { value: 'EUR', label: '€' },
  { value: 'GBP', label: '£' },
  { value: 'JPY', label: '¥' },
  { value: 'CAD', label: 'C$' },
  { value: 'AUD', label: 'A$' },
  { value: 'SGD', label: 'S$' },
  { value: 'CHF', label: 'CHF' },
  { value: 'CNY', label: '¥' },
  { value: 'HKD', label: 'HK$' },
  { value: 'NZD', label: 'NZ$' },
  { value: 'SEK', label: 'kr' },
  { value: 'NOK', label: 'kr' },
  { value: 'DKK', label: 'kr' },
  { value: 'AED', label: 'AED' },
  { value: 'SAR', label: 'SAR' },
  { value: 'KRW', label: '₩' },
  { value: 'BRL', label: 'R$' },
  { value: 'MXN', label: 'Mex$' },
];

export function isSupportedCurrency(
  currency: string,
  rates: Record<string, number> = DEFAULT_FX_RATES
): boolean {
  const code = (currency || '').trim().toUpperCase();
  const rate = rates[code];
  return typeof rate === 'number' && Number.isFinite(rate) && rate > 0;
}

export function convertCurrencyWithMeta(
  amount: number,
  fromCurrency: string = 'USD',
  toCurrency: string = 'USD',
  rates: Record<string, number> = DEFAULT_FX_RATES
): { amount: number; isSupported: boolean; converted: boolean } {
  const safeAmount = Number.isFinite(amount) ? amount : 0;
  const from = (fromCurrency || 'USD').trim().toUpperCase() || 'USD';
  const to = (toCurrency || 'USD').trim().toUpperCase() || 'USD';
  const fromRate = rates[from];
  const toRate = rates[to];

  if (!Number.isFinite(fromRate) || !Number.isFinite(toRate) || fromRate <= 0 || toRate <= 0) {
    return { amount: safeAmount, isSupported: false, converted: false };
  }
  if (from === to) {
    return { amount: safeAmount, isSupported: true, converted: false };
  }
  const usdAmount = safeAmount / fromRate;
  return {
    amount: usdAmount * toRate,
    isSupported: true,
    converted: true,
  };
}

export function convertCurrency(
  amount: number,
  fromCurrency: string = 'USD',
  toCurrency: string = 'USD',
  rates: Record<string, number> = DEFAULT_FX_RATES
): number {
  return convertCurrencyWithMeta(amount, fromCurrency, toCurrency, rates).amount;
}

export function formatFxRateDate(timestamp?: string | null): string {
  if (!timestamp) return '';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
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
