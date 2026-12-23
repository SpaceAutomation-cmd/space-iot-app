'use client';

import { ReactNode, useEffect } from 'react';
import { ThemeProvider } from 'next-themes';
import { StoreProvider } from '@/store/StoreProvider';
import { AuthGuard } from './AuthGuard';
import { PwaManager } from './PwaManager';
import { useAppDispatch } from '@/store/StoreProvider';
import { fetchSystemConfig } from '@/store/slices/configSlice';
import { logout, sessionRefreshed } from '@/store/slices/authSlice';
import { setAuthSessionHandlers } from '@/lib/apiFetch';

/**
 * Loads the public system config. It does NOT validate the session: AuthGuard does that once it
 * has copied the stored token into Redux. (A second getCurrentUser() dispatched here ran before
 * that copy, failed with "No token found" and wiped the restored token — audit P0-1.)
 */
function ConfigLoader() {
  const dispatch = useAppDispatch();
  useEffect(() => {
    dispatch(fetchSystemConfig());
  }, [dispatch]);
  return null;
}

/**
 * Connects lib/apiFetch.ts to Redux: a refreshed session updates the token (and user), an ended
 * session logs out (AuthGuard then redirects to /login). Rendered before AuthGuard, so it is
 * registered before any page issues a request.
 */
function AuthSessionBridge() {
  const dispatch = useAppDispatch();
  useEffect(() => setAuthSessionHandlers({
    onRefreshed: (session) => { dispatch(sessionRefreshed({ token: session.token, user: session.user })); },
    onSessionEnded: () => { dispatch(logout()); },
  }), [dispatch]);
  return null;
}

export function Providers({ children }: { children: ReactNode }) {
  return (
    <StoreProvider>
      <ThemeProvider attribute="class" defaultTheme="system" enableSystem>
        <AuthSessionBridge />
        <ConfigLoader />
        <AuthGuard>
          {children}
        </AuthGuard>
        <PwaManager />
      </ThemeProvider>
    </StoreProvider>
  );
}
