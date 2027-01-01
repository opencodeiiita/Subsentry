'use client';

import { useAuth } from '@clerk/nextjs';
import { useCallback, useEffect, useRef, useState } from 'react';
import { CURRENCY_OPTIONS } from './utils';

export const DISPLAY_CURRENCY_STORAGE_KEY = 'subsentry-display-currency';
import { API_BASE_URL } from './api';

function isSupported(code: unknown): code is string {
  return typeof code === 'string' && CURRENCY_OPTIONS.some((option) => option.value === code);
}

function readCachedCurrency(): string | null {
  try {
    const cached = window.localStorage.getItem(DISPLAY_CURRENCY_STORAGE_KEY);
    return isSupported(cached) ? cached : null;
  } catch {
    return null;
  }
}

function cacheCurrency(code: string) {
  try {
    window.localStorage.setItem(DISPLAY_CURRENCY_STORAGE_KEY, code);
  } catch {
    // The server preference still applies when storage is unavailable.
  }
}

async function readCurrencyResponse(response: Response): Promise<string> {
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(data?.message || `Currency request failed (${response.status})`);
  }
  const code = data?.data?.displayCurrency ?? data?.displayCurrency;
  if (!isSupported(code)) throw new Error('Server returned an unsupported display currency.');
  return code;
}

export function useDisplayCurrency() {
  const { getToken, isLoaded, userId } = useAuth();
  const [displayCurrency, setDisplayCurrencyState] = useState('USD');
  const [currencyError, setCurrencyError] = useState<string | null>(null);
  const currentRef = useRef(displayCurrency);
  useEffect(() => { currentRef.current = displayCurrency; }, [displayCurrency]);

  useEffect(() => {
    if (!isLoaded) return;
    let cancelled = false;
    (async () => {
      if (!userId) {
      setDisplayCurrencyState('USD');
      setCurrencyError(null);
      return;
    }
      // Show the cached choice immediately, then let this account's server
    // preference win. Re-runs when userId changes (account switch).
    const cached = readCachedCurrency();
    if (cached) setDisplayCurrencyState(cached);
    setCurrencyError(null);
      try {
        const token = await getToken();
        if (!token) throw new Error('You must be signed in to load your display currency.');
        const response = await fetch(`${API_BASE_URL}/api/preferences`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const code = await readCurrencyResponse(response);
        if (cancelled) return;
        setDisplayCurrencyState(code);
        cacheCurrency(code);
      } catch (error) {
        if (!cancelled) {
          setCurrencyError(error instanceof Error ? error.message : 'Could not load your display currency.');
        }
      }
    })();
    return () => { cancelled = true; };
  }, [getToken, isLoaded, userId]);

  const setDisplayCurrency = useCallback(async (code: string) => {
    if (!isSupported(code)) {
      setCurrencyError(`Unsupported display currency: ${code}`);
      return;
    }
    const previous = currentRef.current;
    setDisplayCurrencyState(code);
    setCurrencyError(null);
    try {
      const token = await getToken();
      if (!token) throw new Error('You must be signed in to save your display currency.');
      const response = await fetch(`${API_BASE_URL}/api/preferences`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayCurrency: code }),
      });
      const saved = await readCurrencyResponse(response);
      setDisplayCurrencyState(saved);
      cacheCurrency(saved);
    } catch (error) {
      setDisplayCurrencyState(previous);
      setCurrencyError(error instanceof Error ? error.message : 'Could not save your display currency.');
    }
  }, [getToken]);

  return { displayCurrency, setDisplayCurrency, currencyError };
}
