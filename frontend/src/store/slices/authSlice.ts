import { createSlice, createAsyncThunk } from '@reduxjs/toolkit';
import { API_ENDPOINTS } from '@/lib/config';

interface User {
  _id: string;
  email: string;
  name: string;
  avatar?: string;
  authProvider: 'local' | 'google';
  role: string;
  permissions: string[];
  isActive: boolean;
  phone?: string;
  department?: string;
  village?: string;
  project?: string;
  userType?: 'individual' | 'team';
  purposeType?: string;
  purposeDescription?: string;
  subpagePermissions?: string[];
  /** true: subpagePermissions is the complete module grant list (lib/modulePermissions.ts). */
  subpagePermissionsExplicit?: boolean;
  /** Custom role whose matrix set `permissions` / `subpagePermissions` (already applied by the server). */
  customRole?: string | null;
  /** true: an admin set this user's permissions by hand (role changes no longer apply). */
  permissionsOverride?: boolean;
  isEmailVerified?: boolean;
  isPhoneVerified?: boolean;
  twoFactorEnabled?: boolean;
  createdAt: string;
}

interface AuthState {
  user: User | null;
  token: string | null;
  loading: boolean;
  error: string | null;
  isAuthenticated: boolean;
}

// Safe localStorage access
const isBrowser = typeof window !== 'undefined';

const getStoredToken = (): string | null => {
  if (!isBrowser) return null;
  return localStorage.getItem('token');
};

const getStoredUser = (): User | null => {
  if (!isBrowser) return null;
  const userStr = localStorage.getItem('user');
  if (!userStr) return null;
  try { return JSON.parse(userStr); } catch { return null; }
};

const saveAuthData = (token: string, user: User, refreshToken?: string) => {
  if (!isBrowser) return;
  localStorage.setItem('token', token);
  localStorage.setItem('user', JSON.stringify(user));
  if (refreshToken) localStorage.setItem('refreshToken', refreshToken);
};

const clearAuthData = () => {
  if (!isBrowser) return;
  localStorage.removeItem('token');
  localStorage.removeItem('user');
  localStorage.removeItem('refreshToken');
};

// Initialize with null to avoid hydration mismatches
// Auth will be restored from localStorage after client-side mount
const initialState: AuthState = {
  user: null,
  token: null,
  loading: false,
  error: null,
  isAuthenticated: false,
};

/**
 * Login with email and password
 */
export const login = createAsyncThunk(
  'auth/login',
  async (credentials: { email: string; password: string }, { rejectWithValue }) => {
    try {
      const response = await fetch(API_ENDPOINTS.LOGIN, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(credentials),
      });

      const data = await response.json();

      // Email not verified — backend sent a fresh OTP; caller redirects to /verify-otp
      if (response.status === 403 && data.requireEmailVerification) return data;

      if (!response.ok) {
        return rejectWithValue(data.message || 'Login failed');
      }

      // 2FA required — don't save auth yet
      if (data.require2FA) return data;

      saveAuthData(data.token, data.user, data.refreshToken);
      return data;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Network error';
      return rejectWithValue(errorMessage);
    }
  }
);

/**
 * First-time Individual mode setup — sets system to single mode + registers as Admin.
 * Falls back to regular register if admin already exists (returns 403).
 */
export const setupSystem = createAsyncThunk(
  'auth/setup',
  async (userData: { name: string; email: string; password: string; userType?: string; purposeType?: string; purposeDescription?: string }, { rejectWithValue }) => {
    try {
      const response = await fetch(API_ENDPOINTS.SETUP, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(userData),
      });
      const data = await response.json();
      if (!response.ok) return rejectWithValue(data.message || 'Setup failed');
      saveAuthData(data.token, data.user);
      return data;
    } catch (error) {
      return rejectWithValue(error instanceof Error ? error.message : 'Network error');
    }
  }
);

/**
 * Register new user
 */
export const register = createAsyncThunk(
  'auth/register',
  async (userData: { name: string; email: string; password: string; phone?: string; userType?: string; purposeType?: string; purposeDescription?: string }, { rejectWithValue }) => {
    try {
      const response = await fetch(API_ENDPOINTS.REGISTER, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(userData),
      });

      const data = await response.json();

      if (!response.ok) {
        return rejectWithValue(data.message || 'Registration failed');
      }

      // Email verification required — don't log in yet
      if (data.requireEmailVerification) return data;

      saveAuthData(data.token, data.user, data.refreshToken);
      return data;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Network error';
      return rejectWithValue(errorMessage);
    }
  }
);

/**
 * Google OAuth login - SECURE VERSION
 * Sends Google credential token to backend for verification
 */
export const googleLogin = createAsyncThunk(
  'auth/googleLogin',
  async (googleData: { credential: string }, { rejectWithValue }) => {
    try {
      const response = await fetch(API_ENDPOINTS.GOOGLE_AUTH, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(googleData),
      });

      const data = await response.json();

      if (!response.ok) {
        return rejectWithValue(data.message || 'Google login failed');
      }

      saveAuthData(data.token, data.user, data.refreshToken);
      return data;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Network error';
      return rejectWithValue(errorMessage);
    }
  }
);

/**
 * Get current user (for session persistence)
 */
export const getCurrentUser = createAsyncThunk(
  'auth/getCurrentUser',
  async (_, { getState, rejectWithValue }) => {
    try {
      const state = getState() as { auth: AuthState };
      const token = state.auth.token;

      if (!token) {
        return rejectWithValue('No token found');
      }

      const response = await fetch(API_ENDPOINTS.ME, {
        headers: {
          'Authorization': `Bearer ${token}`,
        },
      });

      // Token expired — attempt a silent refresh before giving up
      if (response.status === 401) {
        const storedRefresh = isBrowser ? localStorage.getItem('refreshToken') : null;
        if (storedRefresh) {
          try {
            const refreshRes = await fetch(API_ENDPOINTS.AUTH_REFRESH, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ refreshToken: storedRefresh }),
            });
            if (refreshRes.ok) {
              const refreshData = await refreshRes.json();
              saveAuthData(refreshData.token, refreshData.user, refreshData.refreshToken);
              return refreshData;
            }
          } catch { /* refresh attempt failed, fall through to clear */ }
        }
        clearAuthData();
        return rejectWithValue('SESSION_EXPIRED');
      }

      const data = await response.json();

      if (!response.ok) {
        clearAuthData();
        return rejectWithValue('SESSION_EXPIRED');
      }

      // Update user in localStorage
      if (isBrowser && data.user) {
        localStorage.setItem('user', JSON.stringify(data.user));
      }

      return data;
    } catch {
      // Network/fetch error — backend may be temporarily unreachable.
      // Do NOT clear localStorage; the token is likely still valid.
      return rejectWithValue('NETWORK_ERROR');
    }
  }
);

/**
 * Update current user's profile
 */
export const updateProfile = createAsyncThunk(
  'auth/updateProfile',
  async (profileData: Partial<Pick<User, 'name' | 'phone' | 'department' | 'village' | 'project' | 'userType' | 'purposeType' | 'purposeDescription'>>, { getState, rejectWithValue }) => {
    try {
      const state = getState() as { auth: AuthState };
      const token = state.auth.token;
      if (!token) return rejectWithValue('Not authenticated');

      const response = await fetch(API_ENDPOINTS.AUTH_PROFILE, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
        },
        body: JSON.stringify(profileData),
      });

      const data = await response.json();
      if (!response.ok) return rejectWithValue(data.message || 'Update failed');

      // Sync updated user to localStorage
      saveAuthData(token, data.user);
      return data;
    } catch (error) {
      return rejectWithValue(error instanceof Error ? error.message : 'Network error');
    }
  }
);

/**
 * Send OTP (email verification or resend)
 */
export const sendOTP = createAsyncThunk(
  'auth/sendOTP',
  async (payload: { email?: string; phone?: string; type: string }, { rejectWithValue }) => {
    try {
      const response = await fetch(API_ENDPOINTS.SEND_OTP, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await response.json();
      if (!response.ok) return rejectWithValue(data.message || 'Failed to send OTP');
      return data;
    } catch (error) {
      return rejectWithValue(error instanceof Error ? error.message : 'Network error');
    }
  }
);

/**
 * Verify OTP — email verification returns JWT + user
 */
export const verifyOTP = createAsyncThunk(
  'auth/verifyOTP',
  async (payload: { identifier: string; otp: string; type: string }, { rejectWithValue }) => {
    try {
      const response = await fetch(API_ENDPOINTS.VERIFY_OTP, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await response.json();
      if (!response.ok) return rejectWithValue(data.message || 'Verification failed');
      if (data.token && data.user) {
        saveAuthData(data.token, data.user, data.refreshToken);
      }
      return data;
    } catch (error) {
      return rejectWithValue(error instanceof Error ? error.message : 'Network error');
    }
  }
);

/**
 * Forgot password — sends reset email
 */
export const forgotPassword = createAsyncThunk(
  'auth/forgotPassword',
  async (payload: { email: string }, { rejectWithValue }) => {
    try {
      const response = await fetch(API_ENDPOINTS.FORGOT_PASSWORD, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await response.json();
      if (!response.ok) return rejectWithValue(data.message || 'Failed');
      return data;
    } catch (error) {
      return rejectWithValue(error instanceof Error ? error.message : 'Network error');
    }
  }
);

/**
 * Reset password with token
 */
export const resetPassword = createAsyncThunk(
  'auth/resetPassword',
  async (payload: { token: string; newPassword: string }, { rejectWithValue }) => {
    try {
      const response = await fetch(API_ENDPOINTS.RESET_PASSWORD, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await response.json();
      if (!response.ok) return rejectWithValue(data.message || 'Reset failed');
      return data;
    } catch (error) {
      return rejectWithValue(error instanceof Error ? error.message : 'Network error');
    }
  }
);

/**
 * Login 2FA — verify TOTP code with tempToken
 */
export const login2FA = createAsyncThunk(
  'auth/login2FA',
  async (payload: { tempToken: string; code: string }, { rejectWithValue }) => {
    try {
      const response = await fetch(API_ENDPOINTS.LOGIN_2FA, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await response.json();
      if (!response.ok) return rejectWithValue(data.message || '2FA verification failed');
      saveAuthData(data.token, data.user, data.refreshToken);
      return data;
    } catch (error) {
      return rejectWithValue(error instanceof Error ? error.message : 'Network error');
    }
  }
);

/**
 * Setup 2FA — get secret + QR code
 */
export const setup2FA = createAsyncThunk(
  'auth/setup2FA',
  async (_, { getState, rejectWithValue }) => {
    try {
      const state = getState() as { auth: AuthState };
      const token = state.auth.token;
      if (!token) return rejectWithValue('Not authenticated');
      const response = await fetch(API_ENDPOINTS.SETUP_2FA, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}` },
      });
      const data = await response.json();
      if (!response.ok) return rejectWithValue(data.message || 'Setup failed');
      return data;
    } catch (error) {
      return rejectWithValue(error instanceof Error ? error.message : 'Network error');
    }
  }
);

/**
 * Verify 2FA setup — confirm TOTP code to enable 2FA
 */
export const verify2FA = createAsyncThunk(
  'auth/verify2FA',
  async (payload: { code: string; backupCodes?: string[] }, { getState, rejectWithValue }) => {
    try {
      const state = getState() as { auth: AuthState };
      const token = state.auth.token;
      if (!token) return rejectWithValue('Not authenticated');
      const response = await fetch(API_ENDPOINTS.VERIFY_2FA, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
        body: JSON.stringify(payload),
      });
      const data = await response.json();
      if (!response.ok) return rejectWithValue(data.message || 'Verification failed');
      if (data.user && isBrowser) localStorage.setItem('user', JSON.stringify(data.user));
      return data;
    } catch (error) {
      return rejectWithValue(error instanceof Error ? error.message : 'Network error');
    }
  }
);

/**
 * Disable 2FA
 */
export const disable2FA = createAsyncThunk(
  'auth/disable2FA',
  async (payload: { password: string; code?: string }, { getState, rejectWithValue }) => {
    try {
      const state = getState() as { auth: AuthState };
      const token = state.auth.token;
      if (!token) return rejectWithValue('Not authenticated');
      const response = await fetch(API_ENDPOINTS.DISABLE_2FA, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
        body: JSON.stringify(payload),
      });
      const data = await response.json();
      if (!response.ok) return rejectWithValue(data.message || 'Failed to disable 2FA');
      if (data.user && isBrowser) localStorage.setItem('user', JSON.stringify(data.user));
      return data;
    } catch (error) {
      return rejectWithValue(error instanceof Error ? error.message : 'Network error');
    }
  }
);

/**
 * Change current user's password
 */
export const updatePassword = createAsyncThunk(
  'auth/updatePassword',
  async (payload: { currentPassword: string; newPassword: string }, { getState, rejectWithValue }) => {
    try {
      const state = getState() as { auth: AuthState };
      const token = state.auth.token;
      if (!token) return rejectWithValue('Not authenticated');

      const response = await fetch(API_ENDPOINTS.AUTH_PASSWORD, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });

      const data = await response.json();
      if (!response.ok) return rejectWithValue(data.message || 'Password update failed');
      return data;
    } catch (error) {
      return rejectWithValue(error instanceof Error ? error.message : 'Network error');
    }
  }
);

/**
 * Logout — revokes refresh token server-side then clears local state
 */
export const logoutUser = createAsyncThunk(
  'auth/logoutUser',
  async (_, { getState, dispatch }) => {
    const state = getState() as { auth: AuthState };
    const token = state.auth.token;
    if (token) {
      try {
        const storedRefresh = isBrowser ? localStorage.getItem('refreshToken') : null;
        await fetch(API_ENDPOINTS.LOGOUT, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`,
          },
          body: JSON.stringify({ refreshToken: storedRefresh }),
        });
      } catch { /* ignore network errors — always clear local state */ }
    }
    dispatch(logout());
  }
);

const authSlice = createSlice({
  name: 'auth',
  initialState,
  reducers: {
    logout: (state) => {
      state.user = null;
      state.token = null;
      state.isAuthenticated = false;
      state.error = null;
      clearAuthData();
    },
    clearError: (state) => {
      state.error = null;
    },
    setAuthFromStorage: (state) => {
      // Restore auth from localStorage (for page refresh)
      const token = getStoredToken();
      const user = getStoredUser();
      if (token && user) {
        state.token = token;
        state.user = user;
        state.isAuthenticated = true;
      }
    },
  },
  extraReducers: (builder) => {
    builder
      // Login
      .addCase(login.pending, (state) => {
        state.loading = true;
        state.error = null;
      })
      .addCase(login.fulfilled, (state, action) => {
        state.loading = false;
        state.error = null;
        // 2FA or email verification required — don't set auth yet, caller handles navigation
        if (action.payload.require2FA || action.payload.requireEmailVerification) return;
        state.user = action.payload.user;
        state.token = action.payload.token;
        state.isAuthenticated = true;
      })
      .addCase(login.rejected, (state, action) => {
        state.loading = false;
        state.error = action.payload as string || 'Login failed';
        state.isAuthenticated = false;
      })
      // Setup (individual mode first-time)
      .addCase(setupSystem.pending, (state) => {
        state.loading = true;
        state.error = null;
      })
      .addCase(setupSystem.fulfilled, (state, action) => {
        state.loading = false;
        state.user = action.payload.user;
        state.token = action.payload.token;
        state.isAuthenticated = true;
        state.error = null;
      })
      .addCase(setupSystem.rejected, (state, action) => {
        state.loading = false;
        state.error = action.payload as string || 'Setup failed';
        state.isAuthenticated = false;
      })
      // Register
      .addCase(register.pending, (state) => {
        state.loading = true;
        state.error = null;
      })
      .addCase(register.fulfilled, (state, action) => {
        state.loading = false;
        state.error = null;
        // Email verification required — caller redirects to /verify-otp
        if (action.payload.requireEmailVerification) return;
        state.user = action.payload.user;
        state.token = action.payload.token;
        state.isAuthenticated = true;
      })
      .addCase(register.rejected, (state, action) => {
        state.loading = false;
        state.error = action.payload as string || 'Registration failed';
        state.isAuthenticated = false;
      })
      // Google Login
      .addCase(googleLogin.pending, (state) => {
        state.loading = true;
        state.error = null;
      })
      .addCase(googleLogin.fulfilled, (state, action) => {
        state.loading = false;
        state.user = action.payload.user;
        state.token = action.payload.token;
        state.isAuthenticated = true;
        state.error = null;
      })
      .addCase(googleLogin.rejected, (state, action) => {
        state.loading = false;
        state.error = action.payload as string || 'Google login failed';
        state.isAuthenticated = false;
      })
      // Get Current User
      .addCase(getCurrentUser.pending, (state) => {
        state.loading = true;
      })
      .addCase(getCurrentUser.fulfilled, (state, action) => {
        state.loading = false;
        state.user = action.payload.user;
        state.isAuthenticated = true;
        state.error = null;
      })
      .addCase(getCurrentUser.rejected, (state, action) => {
        state.loading = false; // Always clear loading, even on network errors
        // Only clear auth state on real auth failures (expired/invalid token).
        // For network errors the token may still be valid — keep the user logged in.
        if (action.payload !== 'NETWORK_ERROR') {
          state.user = null;
          state.token = null;
          state.isAuthenticated = false;
        }
      })
      // Update Profile
      .addCase(updateProfile.pending, (state) => {
        state.loading = true;
        state.error = null;
      })
      .addCase(updateProfile.fulfilled, (state, action) => {
        state.loading = false;
        state.user = action.payload.user;
        state.error = null;
      })
      .addCase(updateProfile.rejected, (state, action) => {
        state.loading = false;
        state.error = action.payload as string || 'Update failed';
      })
      // Update Password
      .addCase(updatePassword.pending, (state) => {
        state.loading = true;
        state.error = null;
      })
      .addCase(updatePassword.fulfilled, (state) => {
        state.loading = false;
        state.error = null;
      })
      .addCase(updatePassword.rejected, (state, action) => {
        state.loading = false;
        state.error = action.payload as string || 'Password update failed';
      })
      // Verify OTP — on email verification, issues JWT
      .addCase(verifyOTP.pending, (state) => { state.loading = true; state.error = null; })
      .addCase(verifyOTP.fulfilled, (state, action) => {
        state.loading = false;
        state.error = null;
        if (action.payload.token && action.payload.user) {
          state.user = action.payload.user;
          state.token = action.payload.token;
          state.isAuthenticated = true;
        }
      })
      .addCase(verifyOTP.rejected, (state, action) => {
        state.loading = false;
        state.error = action.payload as string || 'Verification failed';
      })
      // Login 2FA
      .addCase(login2FA.pending, (state) => { state.loading = true; state.error = null; })
      .addCase(login2FA.fulfilled, (state, action) => {
        state.loading = false;
        state.user = action.payload.user;
        state.token = action.payload.token;
        state.isAuthenticated = true;
        state.error = null;
      })
      .addCase(login2FA.rejected, (state, action) => {
        state.loading = false;
        state.error = action.payload as string || '2FA verification failed';
      })
      // Verify 2FA setup (enable)
      .addCase(verify2FA.pending, (state) => { state.loading = true; state.error = null; })
      .addCase(verify2FA.fulfilled, (state, action) => {
        state.loading = false;
        state.error = null;
        if (action.payload.user && state.user) {
          state.user = { ...state.user, twoFactorEnabled: true };
        }
      })
      .addCase(verify2FA.rejected, (state, action) => {
        state.loading = false;
        state.error = action.payload as string || '2FA setup failed';
      })
      // Disable 2FA
      .addCase(disable2FA.pending, (state) => { state.loading = true; state.error = null; })
      .addCase(disable2FA.fulfilled, (state) => {
        state.loading = false;
        state.error = null;
        if (state.user) state.user = { ...state.user, twoFactorEnabled: false };
      })
      .addCase(disable2FA.rejected, (state, action) => {
        state.loading = false;
        state.error = action.payload as string || 'Failed to disable 2FA';
      })
      // Send OTP
      .addCase(sendOTP.pending, (state) => { state.loading = true; state.error = null; })
      .addCase(sendOTP.fulfilled, (state) => { state.loading = false; state.error = null; })
      .addCase(sendOTP.rejected, (state, action) => {
        state.loading = false;
        state.error = action.payload as string || 'Failed to send OTP';
      })
      // Forgot Password
      .addCase(forgotPassword.pending, (state) => { state.loading = true; state.error = null; })
      .addCase(forgotPassword.fulfilled, (state) => { state.loading = false; state.error = null; })
      .addCase(forgotPassword.rejected, (state, action) => {
        state.loading = false;
        state.error = action.payload as string || 'Failed to send reset email';
      })
      // Reset Password
      .addCase(resetPassword.pending, (state) => { state.loading = true; state.error = null; })
      .addCase(resetPassword.fulfilled, (state) => { state.loading = false; state.error = null; })
      .addCase(resetPassword.rejected, (state, action) => {
        state.loading = false;
        state.error = action.payload as string || 'Password reset failed';
      })
      // Setup 2FA
      .addCase(setup2FA.pending, (state) => { state.loading = true; state.error = null; })
      .addCase(setup2FA.fulfilled, (state) => { state.loading = false; state.error = null; })
      .addCase(setup2FA.rejected, (state, action) => {
        state.loading = false;
        state.error = action.payload as string || '2FA setup failed';
      });
  },
});

export const { logout, clearError, setAuthFromStorage } = authSlice.actions;
export default authSlice.reducer;
