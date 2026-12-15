import express from 'express';
import {
  register, login, getMe, googleAuth, logout, setupSystem,
  updateProfile, updatePassword,
  sendOTP, verifyOTP, phoneOtpDisabled,
  forgotPassword, resetPassword,
  refreshTokens,
  setup2FA, verify2FA, disable2FA, login2FA,
} from '../controllers/authController';
import { auth } from '../middleware/auth';
import { authLimiter, strictAuthLimiter, strictUserAuthLimiter, refreshLimiter, logoutLimiter } from '../middleware/rateLimiter';

const router = express.Router();

// ── Public — standard auth ────────────────────────────────────────────────────
router.post('/register',       authLimiter,       register);
router.post('/login',          authLimiter,       login);
router.post('/google',         authLimiter,       googleAuth);
router.post('/setup',          authLimiter,       setupSystem);   // First-time individual setup

// ── Public — OTP ──────────────────────────────────────────────────────────────
router.post('/send-otp',       authLimiter,       sendOTP);       // email_verification or resend
router.post('/verify-otp',     authLimiter,       verifyOTP);     // verify email OTP → issues JWT

// ── Public — Password reset ───────────────────────────────────────────────────
router.post('/forgot-password', strictAuthLimiter, forgotPassword);
router.post('/reset-password',  strictAuthLimiter, resetPassword);

// ── Public — Token refresh ────────────────────────────────────────────────────
router.post('/refresh',        refreshLimiter,    refreshTokens);

// ── Public — Logout ───────────────────────────────────────────────────────────
// No `auth`: an expired access token must not stop the refresh token from being revoked.
// The refresh token in the body is the credential (see authController.logout).
router.post('/logout',         logoutLimiter,     logout);

// ── Public — 2FA login challenge ──────────────────────────────────────────────
router.post('/login-2fa',      authLimiter,       login2FA);

// ── Protected ─────────────────────────────────────────────────────────────────
router.get('/me',              auth, getMe);
router.put('/profile',         auth, updateProfile);
router.put('/password',        auth, strictUserAuthLimiter, updatePassword);

// Protected — phone OTP: disabled (501) until a real SMS provider is integrated (SEC-05)
router.post('/send-phone-otp', auth, authLimiter, phoneOtpDisabled);
router.post('/verify-phone-otp', auth, authLimiter, phoneOtpDisabled);

// Protected — 2FA management
router.post('/setup-2fa',      auth, setup2FA);
router.post('/verify-2fa',     auth, strictUserAuthLimiter, verify2FA);
router.post('/disable-2fa',    auth, strictUserAuthLimiter, disable2FA);

export default router;
