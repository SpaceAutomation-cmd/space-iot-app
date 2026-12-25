import { Request, Response } from 'express';
import { logActivity } from '../utils/logActivity';
import { requestMeta, type RequestMeta } from '../utils/requestMeta';
import {
  addSession, clearRefreshCookie, familyOfToken, readRefreshToken, revokeFamily, rotateRefreshToken, setRefreshCookie,
} from '../utils/refreshSession';
import crypto from 'crypto';
import speakeasy from 'speakeasy';
import QRCode from 'qrcode';
import { encryptTotpSecret, readTotpSecret } from '../utils/totpSecret';
import {
  User, ADMIN_EMAIL_CONST, UserRole,
  DEFAULT_SIGNUP_ROLE, requiresEmailVerification,
} from '../models/User';
import { SetupLock, INITIAL_SETUP_LOCK_ID } from '../models/SetupLock';
import { OTPModel, generateOTP, hashOTP, OTPType } from '../models/OTP';
import bcrypt from 'bcryptjs';
import { OAuth2Client } from 'google-auth-library';
import { SystemConfig, invalidateSystemModeCache } from '../models/SystemConfig';
import { sendOTPEmail, sendPasswordResetEmail } from '../services/emailService';
import {
  signAccessToken,
  signRefreshToken,
  signTotpChallengeToken,
  verifyAccessToken,
  verifyRefreshToken,
  verifyTotpChallengeToken,
  TokenError,
  VerifiedToken,
} from '../utils/tokens';

// ─── Google OAuth client ──────────────────────────────────────────────────────

const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

// ─── Helpers ──────────────────────────────────────────────────────────────────

const isValidEmail = (email: string): boolean =>
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

const isValidPhone = (phone: string): boolean =>
  /^\+?[1-9]\d{6,14}$/.test(phone.replace(/[\s\-().]/g, ''));

import { ROLE_DEFAULT_PERMISSIONS } from '../models/User';
const SUPER_ADMIN_PERMISSIONS: string[] = ROLE_DEFAULT_PERMISSIONS['super_admin'];

/** 7-day access token (keeps backward-compat with existing localStorage clients) */
const generateAccessToken = (userId: string): string => signAccessToken(userId);

/** 30-day rolling refresh token — only accepted by POST /api/auth/refresh */
const generateRefreshToken = (userId: string): string => signRefreshToken(userId);

/** 5-minute temp token issued during 2FA challenge — only accepted by POST /api/auth/login-2fa */
const generateTempToken = (userId: string): string => signTotpChallengeToken(userId);

/** SHA-256 hash a raw token string for safe DB storage */
const hashToken = (raw: string): string =>
  crypto.createHash('sha256').update(raw).digest('hex');

const BACKUP_CODE_COUNT = 8;
const newBackupCode = () => `${crypto.randomBytes(3).toString('hex')}-${crypto.randomBytes(3).toString('hex')}`;

/**
 * Checks a second factor: a TOTP code from the stored (encrypted or legacy) secret, or an
 * unused backup code, which is consumed. A legacy plaintext secret is re-encrypted after a
 * valid TOTP. Mutates `user` (caller saves when `changed`). Never logs the secret.
 */
function checkSecondFactor(user: any, code: unknown): { ok: boolean; backupCodeUsed: boolean; changed: boolean } {
  if (typeof code !== 'string' || code.trim().length === 0 || code.length > 64) {
    return { ok: false, backupCodeUsed: false, changed: false };
  }
  const token = code.trim();
  if (user.twoFactorSecret) {
    try {
      const { secret, legacy } = readTotpSecret(user.twoFactorSecret);
      if (/^\d{6}$/.test(token) && speakeasy.totp.verify({ secret, encoding: 'base32', token, window: 1 })) {
        if (legacy) user.twoFactorSecret = encryptTotpSecret(secret);
        return { ok: true, backupCodeUsed: false, changed: legacy };
      }
    } catch (err) {
      // Unreadable secret (wrong key / corrupt row). Backup codes still work.
      console.error(`2FA secret unreadable for user ${String(user._id)}: ${(err as Error).message}`);
    }
  }
  const codes: string[] = Array.isArray(user.twoFactorBackupCodes) ? user.twoFactorBackupCodes : [];
  const idx = codes.indexOf(hashToken(token.toLowerCase()));
  if (idx === -1) return { ok: false, backupCodeUsed: false, changed: false };
  codes.splice(idx, 1);
  user.twoFactorBackupCodes = codes;
  return { ok: true, backupCodeUsed: true, changed: true };
}

/** Password rules — at least 8 chars, 1 upper, 1 lower, 1 digit */
function validatePassword(password: string): string | null {
  if (password.length < 8) return 'Password must be at least 8 characters long';
  if (!/[A-Z]/.test(password)) return 'Password must contain at least one uppercase letter';
  if (!/[a-z]/.test(password)) return 'Password must contain at least one lowercase letter';
  if (!/[0-9]/.test(password)) return 'Password must contain at least one number';
  return null;
}

// ─── Legacy / migration helpers ───────────────────────────────────────────────

async function ensureUserDefaults(user: any): Promise<void> {
  let changed = false;
  if (user.isActive === undefined) { user.isActive = true; changed = true; }
  if (!user.role) {
    user.role = user.email === ADMIN_EMAIL_CONST ? 'super_admin' : DEFAULT_SIGNUP_ROLE;
    changed = true;
  }
  const roleDefaults = ROLE_DEFAULT_PERMISSIONS[user.role as UserRole] || ['dashboard'];
  if (
    !Array.isArray(user.permissions) ||
    user.permissions.length === 0 ||
    (user.permissions.length === 1 && user.permissions[0] === 'dashboard' && roleDefaults.length > 1)
  ) {
    user.permissions = roleDefaults;
    changed = true;
  }
  if (!Array.isArray(user.subpagePermissions)) { user.subpagePermissions = []; changed = true; }
  if (changed) await user.save();
}

async function enforceSuperAdminIfNeeded(user: any): Promise<void> {
  if (user.email !== ADMIN_EMAIL_CONST) return;
  const needsUpdate =
    user.role !== 'super_admin' ||
    user.isActive === false ||
    !user.permissions ||
    user.permissions.length < SUPER_ADMIN_PERMISSIONS.length;
  if (needsUpdate) {
    user.role = 'super_admin';
    user.isActive = true;
    user.permissions = SUPER_ADMIN_PERMISSIONS;
    await user.save();
  }
}

/**
 * A new sign-in: a new refresh-token family, keeping at most 5 sessions (oldest evicted). The
 * caller sets the httpOnly cookie (setRefreshCookie); the raw token is never put in a response body.
 */
async function attachRefreshToken(user: any, rawToken: string): Promise<void> {
  user.refreshTokens = addSession(user.refreshTokens ?? [], rawToken);
  await user.save();
}

/** Safe user object sent to clients — never includes secrets. */
const buildUserResponse = (user: any) => ({
  _id: user._id,
  email: user.email,
  name: user.name,
  avatar: user.avatar,
  authProvider: user.authProvider,
  role: user.role,
  permissions: user.permissions || [],
  isActive: user.isActive,
  phone: user.phone,
  department: user.department,
  village: user.village,
  project: user.project,
  userType: user.userType || undefined,
  purposeType: user.purposeType,
  purposeDescription: user.purposeDescription,
  subpagePermissions: user.subpagePermissions || [],
  // Lets the UI apply the same module rules as the API (models/modulePermissions.ts).
  subpagePermissionsExplicit: user.subpagePermissionsExplicit === true,
  subpagePermissionsVersion: typeof user.subpagePermissionsVersion === 'number' ? user.subpagePermissionsVersion : null,
  // Custom role whose matrix set the lists above (they are already applied), and whether an admin
  // overrode them by hand. For display; access is decided by the lists.
  customRole: user.customRole ?? null,
  permissionsOverride: user.permissionsOverride === true,
  isEmailVerified: user.isEmailVerified ?? false,
  isPhoneVerified: user.isPhoneVerified ?? false,
  twoFactorEnabled: user.twoFactorEnabled ?? false,
  createdAt: user.createdAt,
});

// ─── Audit helpers (H2) ───────────────────────────────────────────────────────
// Only the email, reason category and client IP are recorded — never passwords, codes or tokens.
const clientIp = (req: Request) => String(req.ip || req.socket?.remoteAddress || '').slice(0, 64);
const auditAuth = (req: Request, user: any, action: string, details: Record<string, unknown> = {}) =>
  void logActivity(
    user ? { _id: user._id, name: user.name, email: user.email, role: user.role } : { email: String(details.email ?? 'unknown').toLowerCase().slice(0, 254) },
    action, 'auth', user?.email, user ? String(user._id) : undefined, { ip: clientIp(req), ...details },
  );

/**
 * Successful sign-in: stamp lastLogin* on the user (saved by the caller's next user.save(), i.e.
 * attachRefreshToken) and return the request metadata for the LOGIN_SUCCESS audit entry.
 */
const stampLogin = (req: Request, user: any): RequestMeta => {
  const meta = requestMeta(req);
  user.lastLoginAt = new Date();
  user.lastLoginIp = meta.ip ?? undefined;
  user.lastLoginLocation = meta.location ?? undefined;
  user.lastLoginUserAgent = meta.userAgentRaw ?? undefined;
  return meta;
};

/** LOGIN_SUCCESS with ip, location, userAgent (summary + raw) and method. */
const auditLoginSuccess = (req: Request, user: any, meta: RequestMeta, method: string, extra: Record<string, unknown> = {}) =>
  auditAuth(req, user, 'LOGIN_SUCCESS', {
    method, ...extra,
    ...(meta.ip ? { ip: meta.ip } : {}),
    location: meta.location, userAgent: meta.userAgent, userAgentRaw: meta.userAgentRaw,
  });

// ─── MAX_ATTEMPTS before lockout ──────────────────────────────────────────────
const MAX_LOGIN_ATTEMPTS = 5;
const LOCK_DURATION_MS = 15 * 60 * 1000; // 15 minutes

/** The one body for every failed password sign-in (L-01): no account existence, type or attempt count. */
export const LOGIN_FAILED_BODY = Object.freeze({
  error: 'Invalid credentials',
  message: 'Email or password is incorrect. After several failed attempts, sign-in is paused for 15 minutes.',
});
/** A real bcrypt hash (cost 10) of a random value: unknown-email logins cost the same as real ones. */
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10);
const OTP_EXPIRY_MINUTES = 10;
const OTP_MAX_ATTEMPTS = 5;

// ─── Register ─────────────────────────────────────────────────────────────────

/**
 * POST /api/auth/register
 * Creates a new user, sends email OTP.
 * Returns requireEmailVerification:true (no JWT until verified).
 */
export const register = async (req: Request, res: Response) => {
  try {
    const { email, password, name, phone, userType, purposeType, purposeDescription } = req.body;

    if (!email || !password || !name) {
      return res.status(400).json({ error: 'Missing required fields', message: 'Please provide name, email, and password' });
    }
    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'Invalid email', message: 'Please provide a valid email address' });
    }

    const pwdError = validatePassword(password);
    if (pwdError) return res.status(400).json({ error: 'Weak password', message: pwdError });

    if (name.trim().length < 2) {
      return res.status(400).json({ error: 'Invalid name', message: 'Name must be at least 2 characters long' });
    }
    if (phone && !isValidPhone(phone)) {
      return res.status(400).json({ error: 'Invalid phone', message: 'Please provide a valid phone number' });
    }

    const existingUser = await User.findOne({ email: email.toLowerCase() });
    if (existingUser) {
      return res.status(400).json({ error: 'Email already registered', message: 'An account with this email already exists' });
    }

    // Self-registration never grants admin. The designated super-admin email is the only
    // exception, and it still cannot log in until the inbox is proven via the email OTP.
    const isAdminEmail = email.toLowerCase() === ADMIN_EMAIL_CONST;
    const role: UserRole = isAdminEmail ? 'super_admin' : DEFAULT_SIGNUP_ROLE;

    const user = new User({
      email: email.toLowerCase(),
      password,
      name: name.trim(),
      phone: phone ? String(phone).trim() : undefined,
      authProvider: 'local',
      role,
      permissions: ROLE_DEFAULT_PERMISSIONS[role] || ['dashboard'],
      userType: userType || 'team',
      purposeType: purposeType || undefined,
      purposeDescription: purposeDescription ? purposeDescription.trim().substring(0, 500) : undefined,
      isEmailVerified: false,
    });
    await user.save();

    // Send email OTP
    await _sendOTPToEmail(email.toLowerCase());

    console.log(`New user registered (pending verification): ${user.email} (role: ${user.role})`);

    res.status(201).json({
      success: true,
      requireEmailVerification: true,
      email: user.email,
      message: 'Account created. Please check your email for a verification code.',
    });
  } catch (error: any) {
    console.error('Registration error:', error);
    if (error.code === 11000) {
      return res.status(400).json({ error: 'Email already registered', message: 'An account with this email already exists' });
    }
    res.status(500).json({ error: 'Registration failed', message: 'An error occurred while creating your account' });
  }
};

// ─── Login ────────────────────────────────────────────────────────────────────

/**
 * POST /api/auth/login
 * Returns JWT + refreshToken on success.
 * If 2FA is enabled: returns { require2FA: true, tempToken } instead.
 */
export const login = async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ error: 'Missing credentials', message: 'Please provide email and password' });
    }
    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'Invalid email', message: 'Please provide a valid email address' });
    }

    // L-01: every pre-session failure (unknown email, Google-only account, wrong password, temporary
    // lock) gets the SAME 401 body, and an unknown email still spends one bcrypt comparison, so
    // neither the response nor its timing tells whether an address is registered. The real reason
    // is in the audit log only.
    const user = await User.findOne({ email: email.toLowerCase() });
    if (!user) {
      await bcrypt.compare(String(password), DUMMY_PASSWORD_HASH);
      auditAuth(req, null, 'LOGIN_FAILED', { email, reason: 'unknown_email' });
      return res.status(401).json(LOGIN_FAILED_BODY);
    }

    if (user.authProvider === 'google') {
      await bcrypt.compare(String(password), DUMMY_PASSWORD_HASH);
      auditAuth(req, user, 'LOGIN_FAILED', { reason: 'wrong_login_method' });
      return res.status(401).json(LOGIN_FAILED_BODY);
    }

    // ── Brute-force check ──────────────────────────────────────────────────────
    // While locked the password is not even compared, so the lock cannot be used as an oracle.
    if (user.isLocked()) {
      await bcrypt.compare(String(password), DUMMY_PASSWORD_HASH);
      auditAuth(req, user, 'LOGIN_FAILED', { reason: 'account_locked' });
      return res.status(401).json(LOGIN_FAILED_BODY);
    }

    await ensureUserDefaults(user);

    const isMatch = await user.comparePassword(password);
    if (!isMatch) {
      // Increment attempts; lock if threshold reached
      user.loginAttempts = (user.loginAttempts || 0) + 1;
      if (user.loginAttempts >= MAX_LOGIN_ATTEMPTS) {
        user.lockUntil = new Date(Date.now() + LOCK_DURATION_MS);
        user.loginAttempts = 0;
        await user.save();
        auditAuth(req, user, 'ACCOUNT_LOCKED', { reason: 'too_many_failed_logins' });
        return res.status(401).json(LOGIN_FAILED_BODY);
      }
      await user.save();
      auditAuth(req, user, 'LOGIN_FAILED', { reason: 'bad_password', attempt: user.loginAttempts });
      return res.status(401).json(LOGIN_FAILED_BODY);
    }

    // Disabled accounts are reported only to someone who knows the password (no enumeration).
    if (user.isActive === false) {
      auditAuth(req, user, 'LOGIN_FAILED', { reason: 'account_disabled' });
      return res.status(403).json({ error: 'Account disabled', message: 'Your account has been disabled. Please contact the administrator.' });
    }

    // Reset lockout on success
    user.loginAttempts = 0;
    user.lockUntil = undefined;

    // ── Email verification gate (checked only AFTER the password matched, so it
    //    does not reveal whether an address is registered) ───────────────────────
    if (requiresEmailVerification(user)) {
      await user.save();
      try {
        await _sendOTPToEmail(user.email);
      } catch (otpErr) {
        // The user can still request a new code from the verification page.
        console.error('Login: failed to send verification OTP:', otpErr);
      }
      return res.status(403).json({
        error: 'Email not verified',
        message: 'Please verify your email address. We sent a new verification code to your inbox.',
        code: 'EMAIL_NOT_VERIFIED',
        requireEmailVerification: true,
        email: user.email,
      });
    }

    await enforceSuperAdminIfNeeded(user);

    // ── 2FA challenge ──────────────────────────────────────────────────────────
    if (user.twoFactorEnabled) {
      await user.save();
      const tempToken = generateTempToken(user._id.toString());
      console.log(`2FA challenge issued: ${user.email}`);
      auditAuth(req, user, 'LOGIN_2FA_CHALLENGE', { method: 'password' });
      return res.json({ success: true, require2FA: true, tempToken });
    }

    // Issue tokens
    const accessToken = generateAccessToken(user._id.toString());
    const rawRefresh = generateRefreshToken(user._id.toString());
    const meta = stampLogin(req, user);
    await attachRefreshToken(user, rawRefresh);
    setRefreshCookie(res, rawRefresh);

    console.log(`User logged in: ${user.email} (role: ${user.role})`);
    auditLoginSuccess(req, user, meta, 'password');

    res.json({
      success: true,
      token: accessToken,
      user: buildUserResponse(user),
    });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ error: 'Login failed', message: 'An error occurred while logging in' });
  }
};

// ─── Get current user ─────────────────────────────────────────────────────────

export const getMe = async (req: Request, res: Response) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) {
      return res.status(404).json({ error: 'User not found', message: 'User account not found' });
    }
    await ensureUserDefaults(user);
    await enforceSuperAdminIfNeeded(user);
    res.json({ success: true, user: buildUserResponse(user) });
  } catch (error) {
    console.error('Get user error:', error);
    res.status(500).json({ error: 'Failed to get user', message: 'An error occurred while fetching user data' });
  }
};

// ─── Google OAuth ─────────────────────────────────────────────────────────────

export const googleAuth = async (req: Request, res: Response) => {
  try {
    const { credential } = req.body;
    if (!credential) {
      return res.status(400).json({ error: 'Missing credential', message: 'Google ID token is required' });
    }

    let payload;
    try {
      const ticket = await googleClient.verifyIdToken({
        idToken: credential,
        audience: process.env.GOOGLE_CLIENT_ID!,
      });
      payload = ticket.getPayload();
      if (!payload) throw new Error('Invalid token payload');
    } catch (verifyError: any) {
      console.error('Google token verification failed:', verifyError.message);
      return res.status(401).json({ error: 'Invalid Google token', message: 'Failed to verify Google authentication. Please try again.' });
    }

    const googleId = payload.sub;
    const email = payload.email;
    const name = payload.name || 'Google User';
    const avatar = payload.picture;

    if (!payload.email_verified) {
      return res.status(400).json({ error: 'Email not verified', message: 'Please verify your email with Google first' });
    }

    let user = await User.findOne({ googleId });

    if (!user) {
      user = await User.findOne({ email: email!.toLowerCase() });

      if (user) {
        if (user.authProvider === 'local') {
          return res.status(400).json({ error: 'Email already registered', message: 'An account with this email exists. Please login with email and password.' });
        }
        if (user.isActive === false) {
          return res.status(403).json({ error: 'Account disabled', message: 'Your account has been disabled. Please contact the administrator.' });
        }
        user.googleId = googleId;
        user.avatar = avatar || user.avatar;
        user.name = name || user.name;
        user.isEmailVerified = true; // Google has already verified the email
        await user.save();
      } else {
        // Google sign-up follows the same least-privilege policy as email registration.
        const role: UserRole = email!.toLowerCase() === ADMIN_EMAIL_CONST ? 'super_admin' : DEFAULT_SIGNUP_ROLE;

        user = new User({
          email: email!.toLowerCase(),
          name,
          googleId,
          avatar,
          authProvider: 'google',
          role,
          permissions: ROLE_DEFAULT_PERMISSIONS[role] || ['dashboard'],
          isEmailVerified: true, // Google verified
        });
        await user.save();
        console.log(`New user registered via Google: ${user.email}`);

        await enforceSuperAdminIfNeeded(user);
        const accessToken = generateAccessToken(user._id.toString());
        const rawRefresh = generateRefreshToken(user._id.toString());
        const meta = stampLogin(req, user);
        await attachRefreshToken(user, rawRefresh);
        setRefreshCookie(res, rawRefresh);
        console.log(`Google login (new): ${user.email}`);
        auditLoginSuccess(req, user, meta, 'google', { newUser: true });
        return res.json({ success: true, token: accessToken, isNewUser: true, user: buildUserResponse(user) });
      }
    } else {
      if (user.isActive === false) {
        return res.status(403).json({ error: 'Account disabled', message: 'Your account has been disabled. Please contact the administrator.' });
      }
      await ensureUserDefaults(user);
      user.name = name;
      user.avatar = avatar || user.avatar;
      user.isEmailVerified = true;
      await user.save();
    }

    await enforceSuperAdminIfNeeded(user);

    // ── 2FA challenge (same gate as password login): no session until login-2fa ──
    if (user.twoFactorEnabled) {
      const tempToken = generateTempToken(user._id.toString());
      console.log(`2FA challenge issued (google): ${user.email}`);
      auditAuth(req, user, 'LOGIN_2FA_CHALLENGE', { method: 'google' });
      return res.json({ success: true, require2FA: true, tempToken, isNewUser: false });
    }

    const accessToken = generateAccessToken(user._id.toString());
    const rawRefresh = generateRefreshToken(user._id.toString());
    const meta = stampLogin(req, user);
    await attachRefreshToken(user, rawRefresh);
    setRefreshCookie(res, rawRefresh);
    console.log(`Google login: ${user.email}`);

    auditLoginSuccess(req, user, meta, 'google');
    res.json({ success: true, token: accessToken, isNewUser: false, user: buildUserResponse(user) });
  } catch (error: any) {
    console.error('Google auth error:', error);
    if (error.code === 11000) {
      return res.status(400).json({ error: 'Account already exists', message: 'An account with this Google ID already exists' });
    }
    res.status(500).json({ error: 'Google authentication failed', message: 'An error occurred during Google authentication' });
  }
};

// ─── Individual mode setup ────────────────────────────────────────────────────

/** A setup lock left 'in_progress' longer than this (e.g. a crash mid-setup) may be taken over. */
const SETUP_LOCK_STALE_MS = 5 * 60 * 1000;

// NOTE: the frontend register page falls back to normal registration when the setup
// error message contains "already" or "complete" — keep that wording.
const SETUP_CLOSED = {
  error: 'Setup already complete',
  message: 'The system is already set up. Use the normal registration form.',
};

/**
 * Acquire the singleton setup lock. Returns true only for the single request that wins.
 * The unique _id index makes the insert atomic across concurrent requests and instances.
 */
async function acquireSetupLock(): Promise<boolean> {
  const now = new Date();
  try {
    await SetupLock.create({ _id: INITIAL_SETUP_LOCK_ID, status: 'in_progress', startedAt: now });
    return true;
  } catch (err: any) {
    if (err?.code !== 11000) throw err;
  }
  // Lock exists. Only a stale, never-completed lock may be taken over (atomically).
  const takenOver = await SetupLock.findOneAndUpdate(
    {
      _id: INITIAL_SETUP_LOCK_ID,
      status: 'in_progress',
      startedAt: { $lt: new Date(now.getTime() - SETUP_LOCK_STALE_MS) },
    },
    { $set: { startedAt: now } },
    { returnDocument: 'after' }
  );
  return !!takenOver;
}

/**
 * POST /api/auth/setup — first-time individual-mode setup.
 * Allowed ONLY while the system is genuinely uninitialized (zero user accounts) and only
 * once: concurrent requests are serialized by the SetupLock, and a completed setup can
 * never be rerun.
 */
export const setupSystem = async (req: Request, res: Response) => {
  let lockHeld = false;
  try {
    const { name, email, password, purposeType, purposeDescription } = req.body;

    if (!name || !email || !password) {
      return res.status(400).json({ error: 'Missing required fields', message: 'Please provide name, email, and password' });
    }
    if (typeof name !== 'string' || typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'Invalid input', message: 'Name, email, and password must be strings' });
    }
    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'Invalid email', message: 'Please provide a valid email address' });
    }
    const pwdError = validatePassword(password);
    if (pwdError) return res.status(400).json({ error: 'Weak password', message: pwdError });

    // Fast path: any existing account means the system is already initialized.
    if (await User.exists({})) {
      return res.status(403).json(SETUP_CLOSED);
    }

    lockHeld = await acquireSetupLock();
    if (!lockHeld) {
      return res.status(409).json({
        error: 'Setup already in progress',
        message: 'Setup is already complete or in progress. Use the normal registration form.',
      });
    }

    // Re-check under the lock: a normal registration may have created a user meanwhile.
    if (await User.exists({})) {
      await SetupLock.updateOne(
        { _id: INITIAL_SETUP_LOCK_ID },
        { $set: { status: 'complete', completedAt: new Date() } }
      );
      lockHeld = false;
      return res.status(403).json(SETUP_CLOSED);
    }

    const firstRole: UserRole = email.toLowerCase() === ADMIN_EMAIL_CONST ? 'super_admin' : 'admin';
    const user = new User({
      email: email.toLowerCase(),
      password,
      name: name.trim(),
      authProvider: 'local',
      role: firstRole,
      permissions: ROLE_DEFAULT_PERMISSIONS[firstRole] || ['dashboard'],
      userType: 'individual',
      purposeType: purposeType || undefined,
      purposeDescription: purposeDescription ? purposeDescription.trim().substring(0, 500) : undefined,
      isEmailVerified: true, // First-run setup on an empty system — skip email verification
    });
    await user.save();

    // Mark setup permanently complete before anything else can fail.
    await SetupLock.updateOne(
      { _id: INITIAL_SETUP_LOCK_ID },
      { $set: { status: 'complete', completedAt: new Date(), adminUser: user._id } }
    );
    lockHeld = false;

    let cfg = await SystemConfig.findOne();
    if (!cfg) cfg = new SystemConfig({ mode: 'single' });
    cfg.mode = 'single';
    await cfg.save();
    invalidateSystemModeCache();

    const accessToken = generateAccessToken(user._id.toString());
    const rawRefresh = generateRefreshToken(user._id.toString());
    await attachRefreshToken(user, rawRefresh);
    setRefreshCookie(res, rawRefresh);

    console.log(`System setup complete. First admin: ${user.email}`);
    res.status(201).json({
      success: true,
      token: accessToken,
      user: buildUserResponse(user),
      message: 'Individual mode configured. You are the system administrator.',
    });
  } catch (error: any) {
    console.error('Setup error:', error);
    // Setup did not complete (no admin was created) — release the lock so it can be retried.
    if (lockHeld) {
      await SetupLock.deleteOne({ _id: INITIAL_SETUP_LOCK_ID, status: 'in_progress' }).catch(() => undefined);
    }
    if (error.code === 11000) {
      return res.status(400).json({ error: 'Email already registered', message: 'An account with this email already exists' });
    }
    res.status(500).json({ error: 'Setup failed', message: 'An error occurred during setup' });
  }
};

// ─── OTP — send ───────────────────────────────────────────────────────────────

/** Internal helper: create + store + send an email OTP. */
async function _sendOTPToEmail(email: string): Promise<void> {
  // Invalidate any existing un-used OTP for this identifier+type
  await OTPModel.deleteMany({ identifier: email, type: 'email_verification' });

  const otp = generateOTP();
  const expiresAt = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);
  await OTPModel.create({ identifier: email, type: 'email_verification', otpHash: hashOTP(otp), expiresAt });
  await sendOTPEmail(email, otp, OTP_EXPIRY_MINUTES);
}

const OTP_TYPES: readonly OTPType[] = ['email_verification', 'phone_verification', 'password_reset'];

/** SEC-05: phone OTP had no SMS provider (codes were only logged). Disabled until one exists. */
function sendPhoneOtpDisabled(res: Response) {
  return res.status(501).json({
    error: 'PHONE_OTP_DISABLED',
    message: 'Phone verification is not available yet',
  });
}

/** POST /api/auth/send-phone-otp and /verify-phone-otp — disabled (501). */
export const phoneOtpDisabled = (_req: Request, res: Response) => sendPhoneOtpDisabled(res);

/**
 * POST /api/auth/send-otp
 * Sends an OTP to email or phone.
 */
export const sendOTP = async (req: Request, res: Response) => {
  try {
    const { email, type } = req.body as { email?: string; type: OTPType };

    if (typeof type !== 'string' || !OTP_TYPES.includes(type)) {
      return res.status(400).json({ error: 'Invalid type', message: 'OTP type must be email_verification, phone_verification, or password_reset' });
    }

    if (type === 'phone_verification') {
      return sendPhoneOtpDisabled(res);
    }

    if (!email) return res.status(400).json({ error: 'Missing email', message: 'Email is required' });
    if (!isValidEmail(email)) return res.status(400).json({ error: 'Invalid email', message: 'Please provide a valid email address' });

    const user = await User.findOne({ email: email.toLowerCase() });
    if (!user) {
      // Don't reveal whether email exists — always return 200
      return res.json({ success: true, message: 'If an account with that email exists, we sent a code.' });
    }

    // L-01: same answer as for an unknown address (no code is sent; nothing to verify).
    if (type === 'email_verification' && user.isEmailVerified) {
      return res.json({ success: true, message: 'If an account with that email exists, we sent a code.' });
    }

    await OTPModel.deleteMany({ identifier: email.toLowerCase(), type });
    const otp = generateOTP();
    const expiresAt = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);
    await OTPModel.create({ identifier: email.toLowerCase(), type, otpHash: hashOTP(otp), expiresAt });
    await sendOTPEmail(email.toLowerCase(), otp, OTP_EXPIRY_MINUTES);

    res.json({ success: true, message: 'Verification code sent to your email' });
  } catch (error) {
    console.error('Send OTP error:', error);
    res.status(500).json({ error: 'Failed to send OTP', message: 'An error occurred while sending the verification code' });
  }
};

// ─── OTP — verify ─────────────────────────────────────────────────────────────

/**
 * POST /api/auth/verify-otp
 * Verifies OTP. On email_verification: issues JWT + user.
 * phone_verification is disabled (501) until SMS delivery exists.
 */
export const verifyOTP = async (req: Request, res: Response) => {
  try {
    const { identifier, otp, type } = req.body as { identifier: string; otp: string; type: OTPType };

    if (typeof identifier !== 'string' || typeof otp !== 'string' || typeof type !== 'string' || !identifier || !otp || !type) {
      return res.status(400).json({ error: 'Missing fields', message: 'identifier, otp, and type are required' });
    }
    if (!OTP_TYPES.includes(type)) {
      return res.status(400).json({ error: 'Invalid type', message: 'OTP type must be email_verification, phone_verification, or password_reset' });
    }
    if (type === 'phone_verification') {
      return sendPhoneOtpDisabled(res);
    }
    if (otp.length !== 6 || !/^\d{6}$/.test(otp)) {
      return res.status(400).json({ error: 'Invalid OTP', message: 'OTP must be a 6-digit number' });
    }

    const record = await OTPModel.findOne({
      identifier: identifier.toLowerCase(),
      type,
      used: false,
    });

    if (!record) {
      return res.status(400).json({ error: 'Invalid or expired OTP', message: 'The verification code is invalid or has expired. Please request a new one.' });
    }

    if (record.expiresAt < new Date()) {
      await record.deleteOne();
      return res.status(400).json({ error: 'OTP expired', message: 'The verification code has expired. Please request a new one.' });
    }

    // Brute-force guard
    if (record.attempts >= OTP_MAX_ATTEMPTS) {
      await record.deleteOne();
      return res.status(429).json({ error: 'Too many attempts', message: 'Too many failed attempts. Please request a new verification code.' });
    }

    if (record.otpHash !== hashOTP(otp)) {
      record.attempts += 1;
      await record.save();
      const remaining = OTP_MAX_ATTEMPTS - record.attempts;
      return res.status(400).json({
        error: 'Invalid OTP',
        message: `Incorrect code. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`,
      });
    }

    // Mark OTP as used
    record.used = true;
    await record.save();

    // ── Email verification ─────────────────────────────────────────────────────
    if (type === 'email_verification') {
      const user = await User.findOne({ email: identifier.toLowerCase() });
      if (!user) {
        return res.status(404).json({ error: 'User not found', message: 'Account not found for this email' });
      }

      user.isEmailVerified = true;
      await ensureUserDefaults(user);
      await enforceSuperAdminIfNeeded(user);
      await user.save();

      const accessToken = generateAccessToken(user._id.toString());
      const rawRefresh = generateRefreshToken(user._id.toString());
      const meta = stampLogin(req, user);
      await attachRefreshToken(user, rawRefresh);
      setRefreshCookie(res, rawRefresh);

      console.log(`Email verified: ${user.email}`);
      auditLoginSuccess(req, user, meta, 'email_verification');
      return res.json({ success: true, token: accessToken, user: buildUserResponse(user) });
    }

    res.status(400).json({ error: 'Invalid type', message: 'Unknown OTP type' });
  } catch (error) {
    console.error('Verify OTP error:', error);
    res.status(500).json({ error: 'Verification failed', message: 'An error occurred during verification' });
  }
};

// ─── Forgot password ──────────────────────────────────────────────────────────

/**
 * POST /api/auth/forgot-password
 * Sends a password-reset link to the email (if it exists).
 */
export const forgotPassword = async (req: Request, res: Response) => {
  try {
    const { email } = req.body;
    if (!email || !isValidEmail(email)) {
      return res.status(400).json({ error: 'Invalid email', message: 'Please provide a valid email address' });
    }

    // Always 200 to avoid email enumeration
    const user = await User.findOne({ email: email.toLowerCase() });
    if (!user || user.authProvider === 'google') {
      return res.json({ success: true, message: 'If an account with that email exists, we sent a reset link.' });
    }

    // Generate a cryptographically random reset token
    const rawToken = crypto.randomBytes(32).toString('hex');
    user.passwordResetToken = hashToken(rawToken);
    user.passwordResetExpires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
    await user.save();

    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:4000';
    const resetLink = `${frontendUrl}/reset-password?token=${rawToken}`;

    await sendPasswordResetEmail(user.email, resetLink);

    console.log(`Password reset email sent: ${user.email}`);
    res.json({ success: true, message: 'If an account with that email exists, we sent a reset link.' });
  } catch (error) {
    console.error('Forgot password error:', error);
    res.status(500).json({ error: 'Failed', message: 'An error occurred. Please try again.' });
  }
};

// ─── Reset password ───────────────────────────────────────────────────────────

/**
 * POST /api/auth/reset-password
 * Validates token, resets password.
 */
export const resetPassword = async (req: Request, res: Response) => {
  try {
    const { token, newPassword } = req.body;
    if (!token || !newPassword) {
      return res.status(400).json({ error: 'Missing fields', message: 'Token and new password are required' });
    }

    const pwdError = validatePassword(newPassword);
    if (pwdError) return res.status(400).json({ error: 'Weak password', message: pwdError });

    const tokenHash = hashToken(token);
    const user = await User.findOne({
      passwordResetToken: tokenHash,
      passwordResetExpires: { $gt: new Date() },
    });

    if (!user) {
      return res.status(400).json({ error: 'Invalid or expired token', message: 'The password reset link is invalid or has expired. Please request a new one.' });
    }

    user.password = newPassword;
    user.passwordResetToken = undefined;
    user.passwordResetExpires = undefined;
    // Following the emailed reset link proves control of the inbox.
    user.isEmailVerified = true;
    user.loginAttempts = 0;
    user.lockUntil = undefined;
    // Revoke all refresh tokens on password reset
    user.refreshTokens = [];
    await user.save();

    console.log(`Password reset: ${user.email}`);
    res.json({ success: true, message: 'Password has been reset successfully. You can now log in.' });
  } catch (error) {
    console.error('Reset password error:', error);
    res.status(500).json({ error: 'Reset failed', message: 'An error occurred while resetting your password' });
  }
};

// ─── Token refresh ────────────────────────────────────────────────────────────

/**
 * POST /api/auth/refresh
 * Reads the refresh token from the httpOnly cookie (utils/refreshSession.ts), rotates it atomically
 * within its family (new cookie) and returns `{ token, user }`: the user object matches GET
 * /api/auth/me. A replayed, already-rotated token revokes the whole family (REFRESH_TOKEN_REUSE).
 */
export const refreshTokens = async (req: Request, res: Response) => {
  try {
    // httpOnly cookie (current clients) or JSON body (one-time migration of older sessions).
    const presented = readRefreshToken(req);
    if (!presented) {
      return res.status(401).json({ error: 'Missing token', message: 'Refresh token is required' });
    }
    const refreshToken = presented.token;

    let verified: VerifiedToken;
    try {
      verified = verifyRefreshToken(refreshToken);
    } catch (err) {
      clearRefreshCookie(res);
      if (err instanceof TokenError && err.code === 'INVALID_TOKEN_TYPE') {
        return res.status(401).json({ error: 'Invalid token type', message: 'Not a refresh token' });
      }
      return res.status(401).json({ error: 'Invalid token', message: 'Refresh token is invalid or expired' });
    }

    const found = await User.findById(verified.userId);
    if (!found || found.isActive === false) {
      clearRefreshCookie(res);
      return res.status(401).json({ error: 'User not found', message: 'Account not found or disabled' });
    }
    if (requiresEmailVerification(found)) {
      return res.status(403).json({
        error: 'Email not verified',
        message: 'Please verify your email address before continuing.',
        code: 'EMAIL_NOT_VERIFIED',
        requireEmailVerification: true,
      });
    }

    // Atomic rotation within the token's family; a replayed (already rotated) token revokes the family.
    const newRawRefresh = generateRefreshToken(found._id.toString());
    const rotation = await rotateRefreshToken(found._id, refreshToken, newRawRefresh);
    if (!rotation.ok) {
      if (rotation.reason === 'reused') {
        auditAuth(req, found, 'REFRESH_TOKEN_REUSE', { security: true, familyRevoked: true, source: presented.source });
        console.warn(`[Auth] Refresh token reuse detected for user ${found._id}: session family revoked`);
        clearRefreshCookie(res);
        return res.status(401).json({ error: 'Token reused', message: 'This session was revoked for your security. Please sign in again.', code: 'REFRESH_REUSE_DETECTED' });
      }
      if (rotation.reason === 'superseded') {
        // A parallel refresh (another tab) already rotated this token; keep the newer cookie.
        return res.status(401).json({ error: 'Token superseded', message: 'This session was refreshed by another tab.', code: 'REFRESH_SUPERSEDED' });
      }
      clearRefreshCookie(res);
      return res.status(401).json({ error: 'Token revoked', message: 'Refresh token has been revoked or expired' });
    }

    const user = rotation.user;
    const newAccess = generateAccessToken(user._id.toString());
    setRefreshCookie(res, newRawRefresh);
    // Same normalization as GET /me, so the returned user matches what /me would return.
    await ensureUserDefaults(user);
    await enforceSuperAdminIfNeeded(user);

    res.json({ success: true, token: newAccess, user: buildUserResponse(user) });
  } catch (error) {
    console.error('Refresh token error:', error);
    res.status(500).json({ error: 'Refresh failed', message: 'An error occurred while refreshing your session' });
  }
};

// ─── 2FA — setup ─────────────────────────────────────────────────────────────

/**
 * POST /api/auth/setup-2fa  [protected]
 * Generates TOTP secret + QR code URL. Does NOT enable 2FA yet.
 */
export const setup2FA = async (req: Request, res: Response) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ error: 'User not found', message: 'Account not found' });

    if (user.twoFactorEnabled) {
      return res.status(400).json({ error: '2FA already enabled', message: 'Two-factor authentication is already enabled on your account' });
    }

    // Generate TOTP secret
    const secret = speakeasy.generateSecret({
      name: `SpaceIoT (${user.email})`,
      length: 20,
    });

    // Generate 8 one-time backup codes. Only their hashes are stored, bound to this
    // pending secret; verify-2fa enables exactly these (never codes sent by the client).
    const backupCodes = Array.from({ length: BACKUP_CODE_COUNT }, newBackupCode);

    // Persist the pending secret, encrypted at rest (enabled=false until user confirms with a code)
    user.twoFactorSecret = encryptTotpSecret(secret.base32);
    user.twoFactorBackupCodes = backupCodes.map(c => hashToken(c));
    await user.save();

    // Generate QR code as data URL
    const qrCodeUrl = await QRCode.toDataURL(secret.otpauth_url!);

    res.json({
      success: true,
      secret: secret.base32,
      qrCodeUrl,
      backupCodes, // shown once — frontend must prompt user to save these
    });
  } catch (error) {
    console.error('Setup 2FA error:', error);
    res.status(500).json({ error: 'Setup failed', message: 'An error occurred while setting up 2FA' });
  }
};

// ─── 2FA — verify & enable ────────────────────────────────────────────────────

/**
 * POST /api/auth/verify-2fa  [protected]
 * Verifies TOTP code and enables 2FA on the account.
 */
export const verify2FA = async (req: Request, res: Response) => {
  try {
    // Any client-supplied `backupCodes` are ignored: the codes were generated and stored by setup-2fa.
    const { code } = req.body as { code?: unknown };
    if (typeof code !== 'string' || !code) return res.status(400).json({ error: 'Missing code', message: '6-digit authenticator code is required' });

    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ error: 'User not found', message: 'Account not found' });

    if (user.twoFactorEnabled) {
      return res.status(400).json({ error: '2FA already enabled', message: 'Two-factor authentication is already enabled on your account' });
    }
    if (!user.twoFactorSecret) {
      return res.status(400).json({ error: 'Not set up', message: 'Please start 2FA setup first' });
    }
    // A setup started before backup codes were stored server-side has none: restart it.
    if (!Array.isArray(user.twoFactorBackupCodes) || user.twoFactorBackupCodes.length === 0) {
      return res.status(400).json({ error: 'Setup expired', message: 'Please restart 2FA setup to get new backup codes' });
    }

    let secret: string;
    let legacy: boolean;
    try {
      ({ secret, legacy } = readTotpSecret(user.twoFactorSecret));
    } catch {
      return res.status(400).json({ error: 'Setup expired', message: 'Please restart 2FA setup' });
    }

    const valid = /^\d{6}$/.test(code.trim()) && speakeasy.totp.verify({
      secret,
      encoding: 'base32',
      token: code.trim(),
      window: 1, // ±30s tolerance
    });

    if (!valid) {
      return res.status(400).json({ error: 'Invalid code', message: 'Incorrect authenticator code. Please try again.' });
    }

    if (legacy) user.twoFactorSecret = encryptTotpSecret(secret);
    user.twoFactorEnabled = true;
    await user.save();

    console.log(`2FA enabled: ${user.email}`);
    res.json({ success: true, message: 'Two-factor authentication enabled successfully', user: buildUserResponse(user) });
  } catch (error) {
    console.error('Verify 2FA error:', error);
    res.status(500).json({ error: 'Verification failed', message: 'An error occurred while enabling 2FA' });
  }
};

// ─── 2FA — disable ────────────────────────────────────────────────────────────

/**
 * POST /api/auth/disable-2fa  [protected]
 * Disables 2FA. Always requires a valid authenticator or backup code; local accounts
 * must also confirm their current password.
 */
export const disable2FA = async (req: Request, res: Response) => {
  try {
    const { password, code } = req.body ?? {};

    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ error: 'User not found', message: 'Account not found' });

    if (!user.twoFactorEnabled) {
      return res.status(400).json({ error: 'Not enabled', message: 'Two-factor authentication is not enabled on your account' });
    }

    // Confirm password (local accounts only: Google accounts have none)
    if (user.authProvider === 'local') {
      if (typeof password !== 'string' || !password) {
        return res.status(400).json({ error: 'Missing password', message: 'Current password is required to disable 2FA' });
      }
      const isMatch = await user.comparePassword(password);
      if (!isMatch) return res.status(401).json({ error: 'Wrong password', message: 'Current password is incorrect' });
    }

    // The second factor is mandatory: a stolen session (or password) alone cannot remove 2FA.
    if (typeof code !== 'string' || !code.trim()) {
      return res.status(400).json({ error: 'Missing code', message: 'An authenticator or backup code is required to disable 2FA' });
    }
    if (!checkSecondFactor(user, code).ok) {
      auditAuth(req, user, 'TWO_FACTOR_DISABLE_FAILED', { reason: 'bad_2fa_code' });
      return res.status(400).json({ error: 'Invalid code', message: 'Incorrect authenticator or backup code' });
    }

    user.twoFactorEnabled = false;
    user.twoFactorSecret = undefined;
    user.twoFactorBackupCodes = [];
    await user.save();

    console.log(`2FA disabled: ${user.email}`);
    res.json({ success: true, message: 'Two-factor authentication disabled', user: buildUserResponse(user) });
  } catch (error) {
    console.error('Disable 2FA error:', error);
    res.status(500).json({ error: 'Failed', message: 'An error occurred while disabling 2FA' });
  }
};

// ─── 2FA — login challenge ────────────────────────────────────────────────────

/**
 * POST /api/auth/login-2fa
 * Validates tempToken + TOTP code, issues full JWT on success.
 */
export const login2FA = async (req: Request, res: Response) => {
  try {
    const { tempToken, code } = req.body;
    if (!tempToken || !code) {
      return res.status(400).json({ error: 'Missing fields', message: 'tempToken and code are required' });
    }

    if (typeof tempToken !== 'string') {
      return res.status(401).json({ error: 'Invalid token type', message: 'Invalid authentication token' });
    }

    let verified: VerifiedToken;
    try {
      verified = verifyTotpChallengeToken(tempToken);
    } catch (err) {
      if (err instanceof TokenError && err.code === 'INVALID_TOKEN_TYPE') {
        return res.status(401).json({ error: 'Invalid token type', message: 'Invalid authentication token' });
      }
      return res.status(401).json({ error: 'Invalid or expired token', message: 'The authentication session has expired. Please log in again.' });
    }

    const user = await User.findById(verified.userId);
    if (!user || user.isActive === false) {
      return res.status(401).json({ error: 'User not found', message: 'Account not found or disabled' });
    }
    if (!user.twoFactorEnabled || !user.twoFactorSecret) {
      return res.status(400).json({ error: '2FA not enabled', message: '2FA is not enabled on this account' });
    }

    // Verify TOTP, else consume a one-time backup code
    const factor = checkSecondFactor(user, code);
    if (!factor.ok) {
      auditAuth(req, user, 'LOGIN_FAILED', { reason: 'bad_2fa_code' });
      return res.status(401).json({ error: 'Invalid code', message: 'Incorrect authenticator code. Please try again.' });
    }
    if (factor.changed) await user.save();

    const accessToken = generateAccessToken(user._id.toString());
    const rawRefresh = generateRefreshToken(user._id.toString());
    const meta = stampLogin(req, user);
    await attachRefreshToken(user, rawRefresh);
    setRefreshCookie(res, rawRefresh);

    console.log(`2FA verified, logged in: ${user.email}`);
    auditLoginSuccess(req, user, meta, `${user.authProvider === 'google' ? 'google' : 'password'}+2fa`, { backupCodeUsed: factor.backupCodeUsed });
    res.json({ success: true, token: accessToken, user: buildUserResponse(user) });
  } catch (error) {
    console.error('Login 2FA error:', error);
    res.status(500).json({ error: 'Authentication failed', message: 'An error occurred during 2FA verification' });
  }
};

// ─── Update profile ───────────────────────────────────────────────────────────

export const updateProfile = async (req: Request, res: Response) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ error: 'User not found', message: 'User account not found' });

    const { name, phone, department, village, project, userType, purposeType, purposeDescription } = req.body;

    if (name !== undefined) {
      if (typeof name !== 'string' || name.trim().length < 2) {
        return res.status(400).json({ error: 'Invalid name', message: 'Name must be at least 2 characters long' });
      }
      user.name = name.trim();
    }
    if (phone !== undefined) user.phone = phone ? String(phone).trim() : undefined;
    if (department !== undefined) user.department = department ? String(department).trim() : undefined;
    if (village !== undefined) user.village = village ? String(village).trim() : undefined;
    if (project !== undefined) user.project = project ? String(project).trim() : undefined;
    if (userType !== undefined && ['individual', 'team'].includes(userType)) user.userType = userType as any;
    if (purposeType !== undefined) {
      const valid = ['water_management', 'agriculture', 'industrial_iot', 'smart_city', 'research', 'other'];
      if (valid.includes(purposeType)) user.purposeType = purposeType as any;
    }
    if (purposeDescription !== undefined) {
      user.purposeDescription = purposeDescription ? String(purposeDescription).trim().substring(0, 500) : undefined;
    }

    await user.save();
    const token = generateAccessToken(user._id.toString());
    res.json({ success: true, token, user: buildUserResponse(user) });
  } catch (error) {
    console.error('Update profile error:', error);
    res.status(500).json({ error: 'Update failed', message: 'An error occurred while updating your profile' });
  }
};

// ─── Update password ──────────────────────────────────────────────────────────

export const updatePassword = async (req: Request, res: Response) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ error: 'User not found', message: 'User account not found' });

    if (user.authProvider === 'google') {
      return res.status(400).json({ error: 'Not supported', message: 'Password change is not available for Google Sign-In accounts' });
    }

    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Missing fields', message: 'Both current and new password are required' });
    }

    const isMatch = await user.comparePassword(currentPassword);
    if (!isMatch) {
      auditAuth(req, user, 'PASSWORD_CHANGE_FAILED', { reason: 'bad_current_password' });
      return res.status(401).json({ error: 'Wrong password', message: 'Current password is incorrect' });
    }

    const pwdError = validatePassword(newPassword);
    if (pwdError) return res.status(400).json({ error: 'Weak password', message: pwdError });

    user.password = newPassword;
    // Revoke all refresh tokens on password change
    user.refreshTokens = [];
    await user.save();
    auditAuth(req, user, 'PASSWORD_CHANGED', { sessionsRevoked: true });

    res.json({ success: true, message: 'Password updated successfully' });
  } catch (error) {
    console.error('Update password error:', error);
    res.status(500).json({ error: 'Update failed', message: 'An error occurred while updating your password' });
  }
};

// ─── Logout ───────────────────────────────────────────────────────────────────

/** User of a still-valid access token in the Authorization header, or null. Never rejects. */
async function accessTokenUser(req: Request): Promise<any | null> {
  const header = req.header('Authorization');
  if (!header?.startsWith('Bearer ')) return null;
  try {
    return await User.findById(verifyAccessToken(header.slice(7)).userId);
  } catch {
    return null;   // expired, forged or wrong type: logout still proceeds
  }
}

/**
 * POST /api/auth/logout   (refresh cookie; legacy: { refreshToken })   — public route (no `auth` middleware)
 *
 * Revokes the session family of the given refresh token and clears the cookie, even when the access token has already expired or is missing:
 * an expired session must still be able to end its refresh token. Holding the raw refresh token is
 * what authorizes revoking it, so the token's own (verified) subject decides whose list it is
 * removed from. An expired / forged refresh token identifies no one and revokes nothing (a stored
 * entry expires with its token). A valid access token only attributes the audit entry when no
 * refresh token identifies the user. Always 200: logout is idempotent and the client clears its
 * session either way.
 */
export const logout = async (req: Request, res: Response) => {
  try {
    const raw = readRefreshToken(req)?.token;
    let user: any = null;
    let revoked = false;
    if (typeof raw === 'string' && raw.length > 0) {
      let userId: string | null = null;
      try { userId = verifyRefreshToken(raw).userId; } catch { userId = null; }
      if (userId) {
        user = await User.findById(userId);
        if (user) {
          // Ends the whole session family (this sign-in), wherever its latest token is.
          const familyId = await familyOfToken(user._id, raw);
          if (familyId) {
            const before = (user.refreshTokens ?? []).length;
            const after = await revokeFamily(user._id, familyId);
            revoked = !!after && (after.refreshTokens ?? []).length < before;
          }
        }
      }
    }
    clearRefreshCookie(res);
    if (!user) user = await accessTokenUser(req);
    // `sessionRevoked`, not "...Token...": the audit sanitizer redacts any key containing "token".
    if (user) auditAuth(req, user, 'LOGOUT', { sessionRevoked: revoked });
    res.json({ success: true, message: 'Logged out successfully', revoked });
  } catch (error) {
    console.error('Logout error:', error);
    res.status(500).json({ error: 'Logout failed', message: 'An error occurred while logging out' });
  }
};
