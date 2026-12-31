'use client';

import { Button, buttonVariants } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Skeleton } from '@/components/ui/skeleton';
import {
  AnalyticsOverview,
  Subscription,
  deleteSubscription,
  exportSubscriptions,
  getAnalyticsOverview,
  getSubscriptions,
  getUserPreferences,
  updateSubscription,
  updateUserPreferences,
} from '@/lib/api';
import { cn, CURRENCY_OPTIONS } from '@/lib/utils';
import { useAuth } from '@clerk/nextjs';
import { AnimatePresence, motion } from 'framer-motion';
import { CreditCard, Download, ListFilter, Plus, RefreshCw } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import CurrencyNote from '../components/CurrencyNote';
import DashboardLayout from '../components/DashboardLayout';
import {
  FilterBar,
  FilterBillingCycle,
  FilterCategory,
  FilterStatus,
  QuickStats,
  RemoveSubscriptionDialog,
  SortDropdown,
  SortField,
  SortOrder,
  SubscriptionCard,
  UpdateSubscriptionModal,
  ViewToggle,
} from '../components/subscriptions';

export default function SubscriptionsPage() {
  const { getToken } = useAuth();
  const [subscriptions, setSubscriptions] = useState<Subscription[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [displayCurrency, setDisplayCurrency] = useState('USD');
  const [analytics, setAnalytics] = useState<AnalyticsOverview | null>(null);
  const [prefsLoaded, setPrefsLoaded] = useState(false);
  const [exportingFormat, setExportingFormat] = useState<'csv' | 'json' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // View state
  const [view, setView] = useState<'grid' | 'list'>('grid');

  // Filter state
  const [statusFilter, setStatusFilter] = useState<FilterStatus>('all');
  const [billingCycleFilter, setBillingCycleFilter] =
    useState<FilterBillingCycle>('all');
  const [categoryFilter, setCategoryFilter] = useState<FilterCategory>('all');

  // Sort state
  const [sortField, setSortField] = useState<SortField>('renewalDate');
  const [sortOrder, setSortOrder] = useState<SortOrder>('asc');

  // Edit/Delete modal state
  const [editingSubscription, setEditingSubscription] =
    useState<Subscription | null>(null);
  const [deletingSubscription, setDeletingSubscription] =
    useState<Subscription | null>(null);

  // Fetch subscriptions from real API
  useEffect(() => {
    const fetchSubscriptions = async () => {
      try {
        setIsLoading(true);
        setError(null);
        const token = await getToken();
        if (!token) {
          setError('Authentication required');
          return;
        }
        const data = await getSubscriptions(token);
        setSubscriptions(data.data || []);
      } catch (err) {
        setError(
          'Failed to load subscriptions. Make sure the server is running.'
        );
        console.error(err);
      } finally {
        setIsLoading(false);
      }
    };

    fetchSubscriptions();
  }, [getToken]);

  useEffect(() => {
    let cancelled = false;

    const loadPreferences = async () => {
      try {
        const token = await getToken();
        if (!token || cancelled) return;
        const prefs = await getUserPreferences(token);
        if (!cancelled && prefs.displayCurrency) {
          setDisplayCurrency(prefs.displayCurrency);
        }
      } catch (err) {
        if (!cancelled) {
          console.error('Failed to load currency preference', err);
        }
      } finally {
        if (!cancelled) setPrefsLoaded(true);
      }
    };

    loadPreferences();
    return () => {
      cancelled = true;
    };
  }, [getToken]);

  // Reload the totals whenever a subscription or the display currency changes
  useEffect(() => {
    if (!prefsLoaded || subscriptions.length === 0) return;
    let ignore = false;

    const fetchTotals = async () => {
      try {
        const token = await getToken();
        if (!token) return;
        const data = await getAnalyticsOverview(token, displayCurrency);
        if (!ignore) setAnalytics(data);
      } catch (err) {
        if (ignore) return;
        console.error('Failed to load totals', err);
        setAnalytics(null);
      }
    };

    fetchTotals();
    return () => {
      ignore = true;
    };
  }, [getToken, displayCurrency, subscriptions, prefsLoaded]);

  const handleCurrencyChange = async (nextCurrency: string) => {
    const previousCurrency = displayCurrency;
    setDisplayCurrency(nextCurrency);
    setActionError(null);

    try {
      const token = await getToken();
      if (!token) return;
      const saved = await updateUserPreferences(token, nextCurrency);
      setDisplayCurrency(saved.displayCurrency);
    } catch (err) {
      console.error('Failed to save currency preference', err);
      setDisplayCurrency(previousCurrency);
      setActionError('Could not save display currency preference. Reverted.');
    }
  };

  const handleExport = async (format: 'csv' | 'json') => {
    try {
      setExportingFormat(format);
      setActionError(null);
      const token = await getToken();
      if (!token) {
        setActionError('Authentication required to export subscriptions.');
        return;
      }

      const { blob, filename } = await exportSubscriptions(token, format);
      const url = URL.createObjectURL(blob);
      try {
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch (err) {
      console.error('Failed to export subscriptions', err);
      setActionError(
        err instanceof Error ? err.message : 'Failed to export subscriptions.'
      );
    } finally {
      setExportingFormat(null);
    }
  };

  // Calculate active filters count
  const activeFiltersCount = [
    statusFilter !== 'all',
    billingCycleFilter !== 'all',
    categoryFilter !== 'all',
  ].filter(Boolean).length;

  // Filter and sort subscriptions
  const filteredAndSortedSubscriptions = useMemo(() => {
    let result = [...subscriptions];

    // Apply filters
    if (statusFilter !== 'all') {
      if (statusFilter === 'trial') {
        result = result.filter((s) => s.isTrial);
      } else if (statusFilter === 'active') {
        result = result.filter((s) => s.status === 'active' && !s.isTrial);
      } else {
        result = result.filter((s) => s.status === statusFilter);
      }
    }
    if (billingCycleFilter !== 'all') {
      result = result.filter((s) => s.billingCycle === billingCycleFilter);
    }
    if (categoryFilter !== 'all') {
      result = result.filter((s) => s.category === categoryFilter);
    }

    // Apply sorting
    result.sort((a, b) => {
      let comparison = 0;
      switch (sortField) {
        case 'renewalDate':
          comparison =
            new Date(a.renewalDate).getTime() -
            new Date(b.renewalDate).getTime();
          break;
        case 'amount':
          comparison = a.amount - b.amount;
          break;
        case 'name':
          comparison = a.name.localeCompare(b.name);
          break;
        case 'createdAt':
          comparison =
            new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
          break;
        case 'category':
          comparison = a.category.localeCompare(b.category);
          break;
      }
      return sortOrder === 'asc' ? comparison : -comparison;
    });

    return result;
  }, [
    subscriptions,
    statusFilter,
    billingCycleFilter,
    categoryFilter,
    sortField,
    sortOrder,
  ]);

  const clearFilters = () => {
    setStatusFilter('all');
    setBillingCycleFilter('all');
    setCategoryFilter('all');
  };

  const handleRefresh = async () => {
    try {
      setIsLoading(true);
      setError(null);
      const token = await getToken();
      if (!token) {
        setError('Authentication required');
        return;
      }
      const data = await getSubscriptions(token);
      setSubscriptions(data.data || []);
    } catch (err) {
      setError('Failed to refresh subscriptions');
      console.error(err);
    } finally {
      setIsLoading(false);
    }
  };

  const handleEditSubscription = async (
    id: string,
    data: Partial<Subscription>
  ) => {
    const token = await getToken();
    if (!token) {
      throw new Error('Authentication required');
    }

    const result = await updateSubscription(token, id, data);
    setSubscriptions((prev) =>
      prev.map((sub) => (sub._id === id ? result.subscription : sub))
    );
  };

  const handleDeleteSubscription = async (id: string) => {
    const token = await getToken();
    if (!token) {
      throw new Error('Authentication required');
    }

    await deleteSubscription(token, id);
    setSubscriptions((prev) => prev.filter((sub) => sub._id !== id));
  };

  return (
    <DashboardLayout
      title="Subscriptions"
      subtitle="Manage all your recurring payments"
    >
      {/* Quick Stats */}
      {!isLoading && subscriptions.length > 0 && (
        <div className="mb-6">
          <div className="flex items-center justify-between gap-4 mb-3">
            <div aria-live="polite">{analytics && <CurrencyNote analytics={analytics} />}</div>
            <select
              aria-label="Display currency"
              value={displayCurrency}
              onChange={(e) => void handleCurrencyChange(e.target.value)}
              className="appearance-none px-3 py-2 text-sm rounded-lg border border-[#2a2a2a] bg-[#0f0f0f] text-gray-300 outline-none cursor-pointer hover:border-[#3a3a3a] transition-colors"
            >
              {CURRENCY_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
          <QuickStats subscriptions={subscriptions} analytics={analytics} />
        </div>
      )}

      {/* Toolbar */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 mb-6">
        <FilterBar
          statusFilter={statusFilter}
          billingCycleFilter={billingCycleFilter}
          categoryFilter={categoryFilter}
          onStatusChange={setStatusFilter}
          onBillingCycleChange={setBillingCycleFilter}
          onCategoryChange={setCategoryFilter}
          onClearFilters={clearFilters}
          activeFiltersCount={activeFiltersCount}
        />

        <div className="flex flex-wrap items-center gap-2 sm:gap-3">
          <SortDropdown
            sortField={sortField}
            sortOrder={sortOrder}
            onSortChange={setSortField}
            onOrderToggle={() =>
              setSortOrder((o) => (o === 'asc' ? 'desc' : 'asc'))
            }
          />

          <ViewToggle view={view} onViewChange={setView} />

          <Button
            variant="secondary"
            size="sm"
            onClick={() => void handleExport('csv')}
            disabled={isLoading || exportingFormat !== null}
            className="gap-1.5"
          >
            <Download className="w-4 h-4" aria-hidden="true" />
            <span>{exportingFormat === 'csv' ? 'Exporting...' : 'Export CSV'}</span>
          </Button>

          <Button
            variant="secondary"
            size="sm"
            onClick={() => void handleExport('json')}
            disabled={isLoading || exportingFormat !== null}
            className="gap-1.5"
          >
            <Download className="w-4 h-4" aria-hidden="true" />
            <span>{exportingFormat === 'json' ? 'Exporting...' : 'Export JSON'}</span>
          </Button>

          <Button
            variant="secondary"
            size="icon"
            onClick={handleRefresh}
            disabled={isLoading}
            title="Refresh"
          >
            <RefreshCw className={cn('w-4 h-4', isLoading && 'motion-safe:animate-spin')} />
          </Button>

          <Link
            href="/subscriptions/new"
            aria-label="Add new subscription"
            className={cn(buttonVariants(), 'ml-auto gap-2 px-3')}
          >
            <Plus aria-hidden="true" className="size-4" />
            <span className="hidden sm:inline">Add New</span>
          </Link>
        </div>
      </div>

      {actionError && (
        <div
          role="alert"
          className="mb-4 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-sm text-red-300"
        >
          {actionError}
        </div>
      )}

      {/* Content */}
      {isLoading ? (
        <div role="status">
          <span className="sr-only">Loading your subscriptions</span>
          <Skeleton className="mb-4 h-5 w-40" />
          <div className={view === 'grid' ? 'grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3' : 'space-y-3'}>
            {[0, 1, 2].map((index) => (
              <div key={index} aria-hidden="true" className="rounded-xl border border-[#1a1a1a] bg-[#0f0f0f] p-4">
                <div className="flex items-center gap-3">
                  <Skeleton className="size-11 shrink-0" />
                  <div className="flex-1 space-y-2">
                    <Skeleton className="h-4 w-1/2" />
                    <Skeleton className="h-3 w-1/3" />
                  </div>
                </div>
                {view === 'grid' && (
                  <div className="mt-5 space-y-3">
                    <Skeleton className="h-7 w-24" />
                    <Skeleton className="h-4 w-2/3" />
                    <Skeleton className="h-6 w-20" />
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      ) : error ? (
        <div className="flex items-center justify-center py-20">
          <div className="text-center">
            <p className="text-red-400 mb-4">{error}</p>
            <button
              onClick={handleRefresh}
              className="px-4 py-2 bg-[#1a1a1a] text-white rounded-lg hover:bg-[#2a2a2a] transition-colors"
            >
              Try Again
            </button>
          </div>
        </div>
      ) : filteredAndSortedSubscriptions.length === 0 ? (
        subscriptions.length === 0 ? (
          <EmptyState
            icon={CreditCard}
            title="No subscriptions yet"
            description="Add your first subscription to track its cost and next renewal."
            action={<Link href="/subscriptions/new" className={buttonVariants()}>Add Your First Subscription</Link>}
          />
        ) : (
          <EmptyState
            icon={ListFilter}
            title="No subscriptions match your filters"
            description="Clear the filters to see all your subscriptions."
            action={<Button variant="secondary" onClick={clearFilters}>Clear Filters</Button>}
          />
        )
      ) : (
        <>
          {/* Results count */}
          <div className="mb-4 text-sm text-gray-500">
            Showing {filteredAndSortedSubscriptions.length} of{' '}
            {subscriptions.length} subscriptions
          </div>

          {/* Subscription Grid/List */}
          <motion.div
            layout
            className={cn(
              view === 'grid'
                ? 'grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4'
                : 'flex flex-col gap-3'
            )}
          >
            <AnimatePresence mode="popLayout">
              {filteredAndSortedSubscriptions.map((subscription, index) => (
                <SubscriptionCard
                  key={subscription._id}
                  subscription={subscription}
                  view={view}
                  index={index}
                  onEdit={() => setEditingSubscription(subscription)}
                  onDelete={() => setDeletingSubscription(subscription)}
                />
              ))}
            </AnimatePresence>
          </motion.div>
        </>
      )}

      <UpdateSubscriptionModal
        subscriptionData={editingSubscription}
        visible={!!editingSubscription}
        onDismiss={() => setEditingSubscription(null)}
        onUpdate={handleEditSubscription}
      />

      <RemoveSubscriptionDialog
        subscriptionData={deletingSubscription}
        open={!!deletingSubscription}
        onOpenChange={(open) => {
          if (!open) setDeletingSubscription(null);
        }}
        onRemove={handleDeleteSubscription}
      />
    </DashboardLayout>
  );
}
