'use client';

import { useAuth } from '@clerk/nextjs';
import { useEffect, useRef, useState } from 'react';
import { getUserPreferences, updateUserPreferences } from './api';
import { CURRENCY_OPTIONS, DEFAULT_FX_RATES } from './utils';

export const DISPLAY_CURRENCY_OPTIONS = [
  ...CURRENCY_OPTIONS,
  ...Object.keys(DEFAULT_FX_RATES)
    .filter((code) => !CURRENCY_OPTIONS.some((option) => option.value === code))
    .map((value) => ({ value, label: value })),
];

type PreferenceState = {
  userId: string;
  currency: string;
  error: string | null;
  saving: boolean;
};

type RequestScope = {
  userId: string;
  controller: AbortController;
  saving: boolean;
};

const isValidOption = (currency: string) =>
  DISPLAY_CURRENCY_OPTIONS.some((option) => option.value === currency);

/** Load one user's preference on each mount/account change; persist only explicit changes. */
export function useDisplayCurrency() {
  const { getToken, isLoaded, isSignedIn, userId } = useAuth();
  const ownerId = isSignedIn ? userId : null;
  const [state, setState] = useState<PreferenceState | null>(null);
  const scopeRef = useRef<RequestScope | null>(null);
  const current = ownerId && state?.userId === ownerId ? state : null;

  useEffect(() => {
    if (!isLoaded || !ownerId) return;
    const scope: RequestScope = { userId: ownerId, controller: new AbortController(), saving: false };
    scopeRef.current = scope;
    const { signal } = scope.controller;

    async function load() {
      try {
        const token = await getToken();
        if (!token) throw new Error('Authentication required');
        if (signal.aborted) return;
        const preference = await getUserPreferences(token, signal);
        if (!signal.aborted) {
          setState({
            userId: scope.userId,
            currency: isValidOption(preference.displayCurrency) ? preference.displayCurrency : 'USD',
            error: null,
            saving: false,
          });
        }
      } catch {
        if (!signal.aborted) {
          setState({ userId: scope.userId, currency: 'USD', error: 'Could not load saved currency. Showing USD.', saving: false });
        }
      }
    }

    void load();
    return () => {
      scope.controller.abort();
      if (scopeRef.current === scope) scopeRef.current = null;
    };
  }, [getToken, isLoaded, ownerId]);

  async function setDisplayCurrency(currency: string) {
    const scope = scopeRef.current;
    if (!scope || scope.userId !== ownerId || !current || scope.saving
        || !isValidOption(currency) || currency === current.currency) return;

    scope.saving = true;
    setState({ ...current, saving: true, error: null });
    const { signal } = scope.controller;
    try {
      const token = await getToken();
      if (!token) throw new Error('Authentication required');
      if (signal.aborted) return;
      const preference = await updateUserPreferences(token, currency, signal);
      if (!signal.aborted) {
        setState({ userId: scope.userId, currency: preference.displayCurrency, error: null, saving: false });
      }
    } catch {
      if (!signal.aborted) {
        setState({ ...current, saving: false, error: 'Could not save currency. Please try again.' });
      }
    } finally {
      scope.saving = false;
    }
  }

  return {
    displayCurrency: current?.currency ?? 'USD',
    currencyReady: Boolean(isLoaded && (!ownerId || current)),
    currencyDisabled: !current || current.saving,
    currencySaving: current?.saving ?? false,
    currencyError: current?.error ?? null,
    setDisplayCurrency,
  };
}
