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

export type CandidateStatus = 'PENDING' | 'PROCESSING' | 'APPROVED' | 'REJECTED' | 'MERGED';
export type CandidateBillingCycle = 'monthly' | 'yearly' | 'weekly' | 'custom';
export type CandidateCategory =
  | 'entertainment'
  | 'music'
  | 'education'
  | 'productivity'
  | 'finance'
  | 'health'
  | 'other';

export interface SubscriptionCandidate {
  _id: string;
  vendorName: string;
  rawVendor?: string;
  vendorIcon?: string;
  confidenceScore: number;
  extractedData?: {
    amount?: number;
    currency?: string;
    billingCycle?: string;
    renewalDate?: string;
    transactionType?: string[];
  };
  status: CandidateStatus;
  signals?: string[];
  createdAt: string;
  updatedAt: string;
}

export type CandidateApprovalOverrides = Partial<{
  name: string;
  amount: number;
  currency: string;
  billingCycle: CandidateBillingCycle;
  category: CandidateCategory;
  renewalDate: string;
}>;

export interface CandidateReviewSubscription {
  _id: string;
  name: string;
  amount: number;
  currency: string;
  billingCycle: CandidateBillingCycle;
  category: CandidateCategory;
  renewalDate: string;
  status: 'active' | 'paused' | 'cancelled';
  source: 'manual' | 'gmail' | 'imported';
}

export interface CandidateApprovalResponse {
  success: true;
  outcome: 'APPROVED' | 'MERGED';
  candidateId: string;
  subscription: CandidateReviewSubscription;
}

export interface CandidateRejectResponse {
  success: true;
  candidate: SubscriptionCandidate;
}

export interface CandidateBatchOutcome {
  candidateId: string;
  status: number;
  success: boolean;
  outcome?: 'APPROVED' | 'MERGED';
  error?: string;
  fields?: Array<{ field: string; message: string }>;
  subscription?: CandidateReviewSubscription;
}

export interface CandidateBatchApproveResponse {
  success: boolean;
  approved: number;
  merged: number;
  failed: number;
  outcomes: CandidateBatchOutcome[];
}

export class CandidateApiError extends Error {
  fields?: Array<{ field: string; message: string }>;
}

async function readApiError(response: Response, fallback: string): Promise<CandidateApiError> {
  try {
    const payload = await response.json();
    const error = new CandidateApiError(
      typeof payload?.error === 'string' ? payload.error : fallback
    );
    if (Array.isArray(payload?.fields)) error.fields = payload.fields;
    return error;
  } catch {
    return new CandidateApiError(fallback);
  }
}

export async function getCandidates(
  token: string,
  status: CandidateStatus = 'PENDING',
  signal?: AbortSignal
): Promise<{ success: true; candidates: SubscriptionCandidate[] }> {
  const response = await fetch(
    `${API_BASE_URL}/api/gmail/candidates?status=${encodeURIComponent(status)}`,
    {
      method: 'GET',
      signal,
      headers: { Authorization: `Bearer ${token}` },
    }
  );

  if (!response.ok) {
    throw await readApiError(response, 'Failed to fetch candidates');
  }

  return response.json();
}

export async function approveCandidate(
  token: string,
  candidateId: string,
  overrides: CandidateApprovalOverrides = {}
): Promise<CandidateApprovalResponse> {
  const response = await fetch(`${API_BASE_URL}/api/gmail/candidates/${candidateId}/approve`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(overrides),
  });

  if (!response.ok) {
    throw await readApiError(response, 'Failed to approve candidate');
  }

  return response.json();
}

export async function rejectCandidate(
  token: string,
  candidateId: string
): Promise<CandidateRejectResponse> {
  const response = await fetch(`${API_BASE_URL}/api/gmail/candidates/${candidateId}/reject`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({}),
  });

  if (!response.ok) {
    throw await readApiError(response, 'Failed to reject candidate');
  }

  return response.json();
}

export async function batchApproveCandidates(
  token: string,
  candidateIds: string[],
  overrides: Record<string, CandidateApprovalOverrides> = {}
): Promise<CandidateBatchApproveResponse> {
  const response = await fetch(`${API_BASE_URL}/api/gmail/candidates/batch-approve`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ candidateIds, overrides }),
  });
  const payload = await response.json().catch(() => null);

  // The API returns HTTP 400 for an all-failed batch, but its per-candidate
  // outcomes are still useful to the UI and must not be discarded.
  if (payload && Array.isArray(payload.outcomes)) {
    return payload as CandidateBatchApproveResponse;
  }

  throw new Error(
    typeof payload?.error === 'string' ? payload.error : 'Failed to approve candidates'
  );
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
