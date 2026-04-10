'use client';

import React, { useState, useEffect, useCallback, Suspense } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { useRouter, useSearchParams } from 'next/navigation';
import { motion, AnimatePresence } from 'framer-motion';
import Image from 'next/image';
import { verifyOTP, sendOTP, clearError } from '@/store/slices/authSlice';
import { OtpInput } from '@/components/OtpInput';
import { RootState, AppDispatch } from '@/store/store';
import { Mail, Phone, AlertCircle, CheckCircle, RefreshCw, ArrowLeft, ShieldCheck } from 'lucide-react';

const RESEND_COOLDOWN = 60; // seconds

function VerifyOTPForm() {
  const dispatch = useDispatch<AppDispatch>();
  const router = useRouter();
  const searchParams = useSearchParams();

  const email = searchParams.get('email') || '';
  const phone = searchParams.get('phone') || '';
  const type = (searchParams.get('type') || 'email_verification') as 'email_verification' | 'phone_verification';
  const redirectTo = searchParams.get('redirect') || '/dashboard';

  const identifier = type === 'phone_verification' ? phone : email;
  const isEmail = type === 'email_verification';

  const [otp, setOtp] = useState('');
  const [localError, setLocalError] = useState('');
  const [success, setSuccess] = useState('');
  const [resendCooldown, setResendCooldown] = useState(0);
  const [resending, setResending] = useState(false);

  const { loading, error, isAuthenticated } = useSelector((s: RootState) => s.auth);

  useEffect(() => { dispatch(clearError()); }, [dispatch]);

  // Redirect if already authenticated (email already verified, direct visit)
  useEffect(() => {
    if (isAuthenticated) router.push(redirectTo);
  }, [isAuthenticated, router, redirectTo]);

  // Redirect to register if no identifier
  useEffect(() => {
    if (!identifier) router.push('/register');
  }, [identifier, router]);

  // Countdown timer for resend
  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = setInterval(() => {
      setResendCooldown(s => {
        if (s <= 1) { clearInterval(timer); return 0; }
        return s - 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [resendCooldown]);

  // Auto-submit when all 6 digits entered
  useEffect(() => {
    if (otp.length === 6) handleVerify();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [otp]);

  const handleVerify = useCallback(async () => {
    if (otp.length !== 6) { setLocalError('Please enter all 6 digits'); return; }
    setLocalError('');
    dispatch(clearError());
    try {
      const result = await dispatch(verifyOTP({ identifier, otp, type })).unwrap();
      setSuccess(isEmail ? 'Email verified! Signing you in…' : 'Phone number verified!');
      if (result.token) {
        setTimeout(() => router.push(redirectTo), 800);
      }
    } catch { /* error shown via state */ }
  }, [otp, identifier, type, dispatch, router, redirectTo, isEmail]);

  const handleResend = async () => {
    if (resendCooldown > 0) return;
    setResending(true);
    setLocalError('');
    dispatch(clearError());
    try {
      await dispatch(sendOTP(
        isEmail ? { email: identifier, type } : { phone: identifier, type }
      )).unwrap();
      setResendCooldown(RESEND_COOLDOWN);
      setOtp('');
    } catch (err) {
      setLocalError(typeof err === 'string' ? err : 'Failed to resend code');
    } finally {
      setResending(false);
    }
  };

  const displayError = error || localError;

  return (
    <div
      className="min-h-screen flex items-center justify-center px-6 py-12"
      style={{ background: 'linear-gradient(160deg, #060b18 0%, #0a1428 45%, #06101e 100%)' }}
    >
      {/* Background circuit pattern */}
      <svg className="absolute inset-0 w-full h-full" aria-hidden="true">
        <defs>
          <pattern id="otp-circuit" x="0" y="0" width="80" height="80" patternUnits="userSpaceOnUse">
            <line x1="0" y1="40" x2="32" y2="40" stroke="#00e5ff" strokeWidth="0.5" />
            <line x1="48" y1="40" x2="80" y2="40" stroke="#00e5ff" strokeWidth="0.5" />
            <line x1="40" y1="0" x2="40" y2="32" stroke="#00e5ff" strokeWidth="0.5" />
            <line x1="40" y1="48" x2="40" y2="80" stroke="#00e5ff" strokeWidth="0.5" />
            <circle cx="40" cy="40" r="4" fill="none" stroke="#00e5ff" strokeWidth="0.5" />
            <circle cx="40" cy="40" r="1.5" fill="#00e5ff" />
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill="url(#otp-circuit)" opacity="0.06" />
      </svg>

      <motion.div
        className="relative z-10 w-full max-w-[420px]"
        initial={{ opacity: 0, y: 24 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.5 }}
      >
        {/* Card */}
        <div className="rounded-2xl border border-[#00e5ff]/10 bg-[#0d1525]/90 backdrop-blur-sm p-8 shadow-2xl">
          {/* Logo */}
          <div className="flex items-center gap-2.5 mb-8">
            <div className="relative">
              <div className="absolute inset-0 bg-[#00e5ff]/20 rounded-xl blur-sm" />
              <Image src="/icon.png" alt="SpaceIoT" width={32} height={32} className="relative w-8 h-8 rounded-xl object-contain" />
            </div>
            <span className="font-display font-bold text-xl text-white">
              Space<span style={{ color: '#00e5ff' }}>IoT</span>
            </span>
          </div>

          {/* Icon + title */}
          <div className="text-center mb-8">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-2xl border border-[#00e5ff]/20 bg-[#00e5ff]/5 mb-4">
              {isEmail
                ? <Mail className="w-7 h-7" style={{ color: '#00e5ff' }} />
                : <Phone className="w-7 h-7" style={{ color: '#00e5ff' }} />
              }
            </div>
            <h1 className="text-2xl font-bold text-white mb-2">
              {isEmail ? 'Verify your email' : 'Verify your phone'}
            </h1>
            <p className="text-sm text-white/45 leading-relaxed">
              We sent a 6-digit code to
            </p>
            <p className="text-sm font-semibold mt-1" style={{ color: '#00e5ff' }}>
              {identifier}
            </p>
          </div>

          {/* Alerts */}
          <AnimatePresence>
            {success && (
              <motion.div
                className="flex items-center gap-2.5 px-4 py-3 bg-emerald-500/8 border border-emerald-500/20 text-emerald-400 text-sm rounded-xl mb-5"
                initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }}
              >
                <CheckCircle className="w-4 h-4 shrink-0" />
                <span>{success}</span>
              </motion.div>
            )}
            {displayError && !success && (
              <motion.div
                className="flex items-center gap-2.5 px-4 py-3 bg-destructive/8 border border-destructive/20 text-destructive text-sm rounded-xl mb-5"
                initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }}
              >
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{displayError}</span>
              </motion.div>
            )}
          </AnimatePresence>

          {/* OTP input */}
          <div className="mb-6">
            <OtpInput
              value={otp}
              onChange={setOtp}
              disabled={loading || !!success}
              autoFocus
            />
          </div>

          {/* Verify button */}
          <button
            onClick={handleVerify}
            disabled={otp.length !== 6 || loading || !!success}
            className="relative w-full py-3.5 rounded-xl font-semibold text-sm text-white disabled:opacity-50 disabled:cursor-not-allowed transition-all duration-200 group overflow-hidden mb-4"
            style={{ background: 'linear-gradient(135deg, #00b8d4 0%, #4f46e5 100%)' }}
          >
            <div className="absolute inset-0 bg-gradient-to-r from-transparent via-white/10 to-transparent -translate-x-full group-hover:translate-x-full transition-transform duration-700" />
            <span className="relative z-10 flex items-center justify-center gap-2">
              {loading ? (
                <>
                  <motion.div
                    className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full"
                    animate={{ rotate: 360 }} transition={{ duration: 0.8, repeat: Infinity, ease: 'linear' }}
                  />
                  Verifying…
                </>
              ) : (
                <>
                  <ShieldCheck className="w-4 h-4" />
                  Verify Code
                </>
              )}
            </span>
          </button>

          {/* Resend */}
          <div className="text-center">
            <p className="text-sm text-white/40 mb-2">Didn&apos;t receive the code?</p>
            <button
              onClick={handleResend}
              disabled={resendCooldown > 0 || resending}
              className="inline-flex items-center gap-1.5 text-sm font-medium disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              style={{ color: resendCooldown > 0 ? 'rgba(255,255,255,0.3)' : '#00e5ff' }}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${resending ? 'animate-spin' : ''}`} />
              {resendCooldown > 0 ? `Resend in ${resendCooldown}s` : resending ? 'Sending…' : 'Resend code'}
            </button>
          </div>

          {/* Back link */}
          <div className="mt-6 pt-5 border-t border-white/5 text-center">
            <button
              onClick={() => router.push('/register')}
              className="inline-flex items-center gap-1.5 text-xs text-white/30 hover:text-white/60 transition-colors"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              Back to registration
            </button>
          </div>
        </div>

        {/* Footer */}
        <p className="text-center text-xs text-white/20 mt-6">
          © {new Date().getFullYear()} Space Autotech
        </p>
      </motion.div>
    </div>
  );
}

export default function VerifyOTPPage() {
  return (
    <Suspense fallback={null}>
      <VerifyOTPForm />
    </Suspense>
  );
}
