'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '@clerk/nextjs';
import { API_BASE_URL } from './api';
import { CURRENCY_OPTIONS } from './utils';

const STORAGE_KEY = 'subsentry-display-currency';
const SUPPORTED = new Set(CURRENCY_OPTIONS.map((option) => option.value));

const validCurrency = (value: unknown): string | null =>
  typeof value === 'string' && SUPPORTED.has(value.toUpperCase())
    ? value.toUpperCase()
    : null;

export function useDisplayCurrency() {
  const { getToken, isSignedIn } = useAuth();
  const [displayCurrency, setDisplayCurrencyState] = useState('USD');
  const [isSavingCurrency, setIsSavingCurrency] = useState(false);
  const [currencyError, setCurrencyError] = useState<string | null>(null);
  const loadedForUser = useRef(false);


  useEffect(() => {
    if (!isSignedIn || loadedForUser.current) return;
    loadedForUser.current = true;
    let cancelled = false;
    (async () => {
      try {
        const token = await getToken();
        const response = await fetch(`${API_BASE_URL}/api/preferences/display-currency`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (!response.ok) return;
        const payload = await response.json();
        const saved = validCurrency(payload?.data?.displayCurrency);
        if (!cancelled && saved) {
          setDisplayCurrencyState(saved);
          window.localStorage.setItem(STORAGE_KEY, saved);
        }
      } catch {
        // The cached/default currency remains usable if the preference API is unavailable.
      }
    })();
    return () => { cancelled = true; };
  }, [getToken, isSignedIn]);

  const setDisplayCurrency = useCallback(async (next: string) => {
    const currency = validCurrency(next);
    if (!currency) return;
    const previous = displayCurrency;
    setDisplayCurrencyState(currency);
    window.localStorage.setItem(STORAGE_KEY, currency);
    setCurrencyError(null);
    setIsSavingCurrency(true);
    try {
      const token = await getToken();
      const response = await fetch(`${API_BASE_URL}/api/preferences/display-currency`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ displayCurrency: currency }),
      });
      if (!response.ok) throw new Error('Unable to save display currency');
    } catch {
      setDisplayCurrencyState(previous);
      window.localStorage.setItem(STORAGE_KEY, previous);
      setCurrencyError('Could not save your display currency. Please try again.');
    } finally {
      setIsSavingCurrency(false);
    }
  }, [displayCurrency, getToken]);

  return { displayCurrency, setDisplayCurrency, isSavingCurrency, currencyError };
}
