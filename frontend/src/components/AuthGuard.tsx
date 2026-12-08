'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { useSelector, useDispatch } from 'react-redux';
import { RootState, AppDispatch } from '@/store/store';
import { getCurrentUser, setAuthFromStorage } from '@/store/slices/authSlice';
import { getAccessToken } from '@/lib/apiFetch';

interface AuthGuardProps {
  children: React.ReactNode;
}

// Routes that require authentication (logged-out visitors are sent to /login?redirect=…)
const protectedRoutes = ['/dashboard', '/devices', '/manifolds', '/device', '/ttn', '/scada', '/oms', '/reports', '/sld', '/command-area-map', '/admin', '/tickets', '/documents', '/settings', '/onboarding', '/console'];

// Admin access is not decided here: the Admin Panel checks the role/page itself and the backend
// enforces it on every /api/admin request. (An unused admin-only route list was removed, audit P3.)

// Routes that should redirect to dashboard if already authenticated
const authRoutes = ['/login', '/register'];

// Routes that bypass all auth redirects (OTP flow pages)
const bypassRoutes = ['/verify-otp', '/forgot-password', '/reset-password'];

// Check localStorage directly (same reader as lib/apiFetch.ts; ignores "null" / "undefined")
const getStoredToken = (): string | null => (typeof window === 'undefined' ? null : getAccessToken());

export function AuthGuard({ children }: AuthGuardProps) {
  const router = useRouter();
  const pathname = usePathname();
  const dispatch = useDispatch<AppDispatch>();
  const { isAuthenticated, token, loading, user } = useSelector((state: RootState) => state.auth);
  const [isInitialized, setIsInitialized] = useState(false);
  const validatedTokenRef = useRef<string | null>(null);

  const isProtectedRoute = protectedRoutes.some(route => pathname?.startsWith(route));
  const isAuthRoute = authRoutes.some(route => pathname?.startsWith(route));
  const isBypassRoute = bypassRoutes.some(route => pathname?.startsWith(route));

  // Initialize auth state from localStorage on mount
  useEffect(() => {
    if (!isInitialized) {
      dispatch(setAuthFromStorage());
      setIsInitialized(true);
    }
  }, [dispatch, isInitialized]);

  // Verify token once per token value (prevents re-dispatch loops)
  useEffect(() => {
    if (!isInitialized) return;

    if (!token) {
      validatedTokenRef.current = null;
      return;
    }

    if (validatedTokenRef.current !== token) {
      validatedTokenRef.current = token;
      dispatch(getCurrentUser());
    }
  }, [token, dispatch, isInitialized]);

  // Handle redirects - check localStorage directly to avoid race conditions
  useEffect(() => {
    if (!isInitialized) return;
    // Never redirect away from OTP / forgot-password / reset-password pages
    if (isBypassRoute) return;

    const storedToken = getStoredToken();

    // Redirect to login if trying to access protected route without auth
    if (isProtectedRoute && !storedToken && !loading) {
      router.push(`/login?redirect=${encodeURIComponent(pathname || '/dashboard')}`);
    }
    // Redirect to dashboard if already authenticated and trying to access auth routes
    // Require `user` (server-validated) to avoid redirect loops when token is stale/expired
    else if (isAuthRoute && storedToken && user) {
      router.push('/dashboard');
    }
  }, [isAuthenticated, isProtectedRoute, isAuthRoute, isBypassRoute, token, pathname, router, loading, isInitialized, user]);

  // Show nothing while initializing to prevent flash
  if (!isInitialized && isProtectedRoute) {
    return null;
  }

  return <>{children}</>;
}
