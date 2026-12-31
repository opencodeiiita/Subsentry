const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:5000';

/** A failed API request, with what the interface needs to react to it. */
export class ApiError extends Error {
  code?: string;
  reconnectRequired = false;
  retryAfter = 0; // seconds
}

type ErrorBody = {
  error?: string | { code?: string; message?: string };
  code?: string;
  reconnectRequired?: boolean;
  retryAfter?: number;
} | null;

/** Some endpoints send `error` as text, others (login, rate limits) as an object. */
export function toApiError(response: Response, data: ErrorBody, fallback: string): ApiError {
  const detail = typeof data?.error === 'object' ? data.error : { message: data?.error, code: data?.code };
  const signedOut = response.status === 401 && !data?.reconnectRequired;
  const error = new ApiError(
    signedOut ? 'Your session has expired. Please sign in again.' : detail?.message || fallback
  );
  error.code = detail?.code;
  error.reconnectRequired = Boolean(data?.reconnectRequired);
  error.retryAfter = data?.retryAfter ?? (Number(response.headers.get('Retry-After')) || 0);
  return error;
}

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

export interface UserPreferences {
  displayCurrency: string;
  isDefault: boolean;
  updatedAt?: string;
}

export async function getUserPreferences(token: string): Promise<UserPreferences> {
  const response = await fetch(`${API_BASE_URL}/api/preferences`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || typeof data?.displayCurrency !== 'string') {
    throw new Error(data?.message || 'Failed to load preferences');
  }
  return data;
}

export async function updateUserPreferences(
  token: string,
  displayCurrency: string
): Promise<UserPreferences> {
  const response = await fetch(`${API_BASE_URL}/api/preferences`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ displayCurrency }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || typeof data?.displayCurrency !== 'string') {
    throw new Error(data?.message || 'Failed to save preferences');
  }
  return data;
}

function parseExportFilename(disposition: string | null, format: 'csv' | 'json'): string {
  if (disposition) {
    const match = disposition.match(/filename="?([^";\r\n]+)"?/i);
    if (match?.[1]) {
      const cleaned = match[1].replace(/[\\/:*?"<>|]/g, '').trim();
      if (cleaned) return cleaned;
    }
  }
  return `subsentry-subscriptions.${format}`;
}

export async function exportSubscriptions(
  token: string,
  format: 'csv' | 'json'
): Promise<{ blob: Blob; filename: string }> {
  const params = new URLSearchParams({ format });
  const response = await fetch(`${API_BASE_URL}/api/subscriptions/export?${params}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.message || 'Failed to export subscriptions');
  }

  const blob = await response.blob();
  const filename = parseExportFilename(response.headers.get('Content-Disposition'), format);
  return { blob, filename };
}
