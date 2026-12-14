'use client';

import { ShimmerButton } from '@/components/ui/aceternity';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { EmptyState } from '@/components/ui/empty-state';
import {
  Subscription,
  deleteSubscription,
  getSubscriptions,
  updateSubscription,
} from '@/lib/api';
import { cn, CURRENCY_OPTIONS } from '@/lib/utils';
import { useAuth } from '@clerk/nextjs';
import { AnimatePresence, motion } from 'framer-motion';
import { CreditCard, RefreshCw, SearchX } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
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
            <div className="text-sm text-gray-400">Totals shown in</div>
            <select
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
          <QuickStats subscriptions={subscriptions} displayCurrency={displayCurrency} />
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

        <div className="flex items-center gap-3">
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
            size="icon"
            onClick={handleRefresh}
            disabled={isLoading}
            title="Refresh"
          >
            <RefreshCw className={cn('w-4 h-4', isLoading && 'motion-safe:animate-spin')} />
          </Button>

          <Link href="/subscriptions/new" className="ml-auto">
            <ShimmerButton className="flex items-center gap-2 h-10 px-4">
              <span className="sm:hidden" aria-hidden="true">+</span>
<span className="sr-only sm:not-sr-only">+ Add New</span>
            </ShimmerButton>
          </Link>
        </div>
      </div>

      {/* Content */}
    {isLoading ? (
        <div role="status" aria-live="polite">
          <span className="sr-only">Loading your subscriptions...</span>
          <Skeleton className="h-4 w-40 mb-4" />
          <div
            className={cn(
              view === 'grid'
                ? 'grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4'
                : 'flex flex-col gap-3'
            )}
          >
            {Array.from({ length: 6 }).map((_, index) => (
              <div
                key={index}
                aria-hidden="true"
                className="rounded-2xl border border-[#1a1a1a] bg-[#0f0f0f] p-5"
              >
                <div className="flex items-center gap-3">
                  <Skeleton className="h-12 w-12 rounded-xl shrink-0" />
                  <div className="flex-1 space-y-2">
                    <Skeleton className="h-4 w-3/4" />
                    <Skeleton className="h-3 w-1/2" />
                  </div>
                </div>
                {view === 'grid' && (
                  <div className="mt-5 space-y-4">
                    <Skeleton className="h-8 w-28" />
                    <Skeleton className="h-4 w-full" />
                    <Skeleton className="h-4 w-2/3" />
                    <Skeleton className="h-8 w-full" />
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
            description="Add your first subscription to start tracking recurring payments."
            action={
              <Link
                href="/subscriptions/new"
                className="inline-flex items-center justify-center px-4 py-2 rounded-lg bg-white text-black text-sm font-medium hover:bg-gray-200 transition-colors"
              >
                + Add Subscription
              </Link>
            }
          />
        ) : (
          <EmptyState
            icon={SearchX}
            title="No matching subscriptions"
            description="Try clearing your filters to see all subscriptions."
            action={
              <Button variant="secondary" onClick={clearFilters}>
                Clear Filters
              </Button>
            }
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