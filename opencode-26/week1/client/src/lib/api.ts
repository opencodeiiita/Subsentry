const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:5000';

export interface Subscription {
  _id: string;
  userId: string;
  name: string;
  amount: number;
  currency: string;
  billingCycle: 'monthly' | 'yearly' | 'weekly' | 'custom';
  category: 'entertainment' | 'music' | 'education' | 'productivity' | 'finance' | 'health' | 'other';
  renewalDate: string;
  isTrial: boolean;
  trialEndsAt?: string;
  source: 'manual' | 'gmail' | 'imported';
  status: 'active' | 'paused' | 'cancelled';
  createdAt: string;
  updatedAt: string;
}

export interface SubscriptionResponse {
  data: Subscription[];
  meta?: {
    monthlySpend?: number;
    yearlySpend?: number;
  };
}

export interface AnalyticsOverview {
  overview: {
    monthlySpend: number;
    yearlySpend: number;
    activeCount: number;
    trialCount: number;
  };
  categories: { category: string; spend: number; percentage: number }[];
  trendSeries: { month: string; amount: number }[];
  displayCurrency: string;
  isEstimated: boolean;
  rateTimestamp: string;
  byCurrency: {
    currency: string;
    monthlyTotal: number;
    yearlyTotal: number;
    count: number;
  }[];
  unconverted: {
    id: string;
    name: string;
    amount: number;
    currency: string;
    billingCycle: string;
  }[];
}

export async function getAnalyticsOverview(
  token: string,
  displayCurrency: string
): Promise<AnalyticsOverview> {
  const params = new URLSearchParams({ displayCurrency });
  const response = await fetch(`${API_BASE_URL}/api/analytics/overview?${params}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    throw new Error(data?.message || 'Failed to fetch analytics');
  }
  return data;
}

export async function getSubscriptions(token: string): Promise<SubscriptionResponse> {
  const response = await fetch(`${API_BASE_URL}/api/subscriptions`, {
    method: 'GET',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
    },
  });

  if (!response.ok) {
    throw new Error('Failed to fetch subscriptions');
  }

  const payload = await response.json();

  if (Array.isArray(payload?.subscriptions)) {
    return {
      data: payload.subscriptions,
      meta: payload.meta ?? {},
    };
  }

  return payload;
}

export async function createSubscription(
  token: string,
  data: Omit<Subscription, '_id' | 'userId' | 'createdAt' | 'updatedAt'>
): Promise<{ message: string; subscription: Subscription }> {
  const response = await fetch(`${API_BASE_URL}/api/subscriptions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
    },
    body: JSON.stringify(data),
  });

  if (!response.ok) {
    throw new Error('Failed to create subscription');
  }

  return response.json();
}

export async function updateSubscription(
  token: string,
  id: string,
  data: Partial<Omit<Subscription, '_id' | 'userId' | 'createdAt' | 'updatedAt'>>
): Promise<{ message: string; subscription: Subscription }> {
  const response = await fetch(`${API_BASE_URL}/api/subscriptions/${id}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
    },
    body: JSON.stringify(data),
  });

  if (!response.ok) {
    const error = await response.text();
    console.error('Update subscription error:', error);
    throw new Error('Failed to update subscription');
  }

  return response.json();
}

export async function deleteSubscription(
  token: string,
  id: string
): Promise<{ message: string }> {
  const response = await fetch(`${API_BASE_URL}/api/subscriptions/${id}`, {
    method: 'DELETE',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
    },
  });

  if (!response.ok) {
    const error = await response.text();
    console.error('Delete subscription error:', error);
    throw new Error('Failed to delete subscription');
  }

  return response.json();
}
