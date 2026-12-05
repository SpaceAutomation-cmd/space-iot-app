import { useEffect, useState } from 'react';

/**
 * Whether an auth token is stored in this browser — hydration-safe (audit M5).
 *
 * The server cannot see localStorage, so reading it during render makes the first client render
 * differ from the server HTML (React hydration error). This hook therefore returns `false` during
 * SSR and the first client render, and reads localStorage only after mount (in an effect).
 * Use it only for cosmetic choices (e.g. "Sign in" vs "Open dashboard"), never for access control.
 */
export function useHasStoredToken(): boolean {
  const [hasToken, setHasToken] = useState(false);
  useEffect(() => {
    let stored = false;
    try {
      stored = !!window.localStorage.getItem('token');
    } catch {
      stored = false; // storage blocked (private mode, site data disabled)
    }
    setHasToken(stored);
  }, []);
  return hasToken;
}
