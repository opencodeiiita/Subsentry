'use client';

import { useAuth } from '@clerk/nextjs';
import { useEffect, useRef, useState } from 'react';
import { getPreferences, updatePreferences } from './api';
import { CURRENCY_OPTIONS } from './utils';

type PreferenceState = {
  owner: string;
  currency: string;
  error: string | null;
};

const isKnownCurrency = (code: unknown): code is string =>
  CURRENCY_OPTIONS.some(option => option.value === code);

/**
 * Server-owned preference, shared by all pages that display currency.
 * Never write the initial fallback before GET completes; a refresh must not
 * replace an existing saved preference. The owner tag hides stale user data.
 */
export function useDisplayCurrency() {
  const { getToken, isLoaded, userId } = useAuth();
  const [preference, setPreference] = useState<PreferenceState | null>(null);
  const [savingOwner, setSavingOwner] = useState<string | null>(null);
  const savesInFlight = useRef(new Set<string>());

  const current = preference?.owner === userId ? preference : null;
  const displayCurrency = current?.currency ?? 'USD';
  const currencyReady = Boolean(isLoaded && (!userId || current));
  const currencySaving = Boolean(userId && savingOwner === userId);

  useEffect(() => {
    if (!isLoaded || !userId) return;
    let cancelled = false;

    async function load(owner: string) {
      try {
        const token = await getToken();
        if (!token) throw new Error('Authentication required');
        const data = await getPreferences(token);
        if (!cancelled) {
          setPreference({
            owner,
            currency: isKnownCurrency(data.displayCurrency) ? data.displayCurrency : 'USD',
            error: null,
          });
        }
      } catch {
        if (!cancelled) {
          setPreference({ owner, currency: 'USD', error: 'Could not load saved currency. Using USD.' });
        }
      }
    }

    void load(userId);
    return () => { cancelled = true; };
  }, [isLoaded, userId, getToken]);

  async function setDisplayCurrency(currency: string) {
    if (!userId || !current || !isKnownCurrency(currency) ||
        savesInFlight.current.has(userId) || currency === displayCurrency) return;

    const owner = userId;
    savesInFlight.current.add(owner);
    setSavingOwner(owner);
    try {
      const token = await getToken();
      if (!token) throw new Error('Authentication required');
      const data = await updatePreferences(token, currency);
      if (!isKnownCurrency(data.displayCurrency)) {
        throw new Error('Unexpected preference response');
      }
      setPreference(previous => previous?.owner === owner
        ? { owner, currency: data.displayCurrency, error: null }
        : previous);
    } catch {
      setPreference(previous => previous?.owner === owner
        ? { ...previous, error: 'Could not save currency. Please try again.' }
        : previous);
    } finally {
      savesInFlight.current.delete(owner);
      setSavingOwner(previous => previous === owner ? null : previous);
    }
  }

  return {
    displayCurrency, setDisplayCurrency, currencyReady, currencySaving,
    currencyError: current?.error ?? null,
  };
}
