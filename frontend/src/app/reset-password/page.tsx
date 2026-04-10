'use client';

import React, { useState, Suspense } from 'react';
import { useDispatch } from 'react-redux';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { motion, AnimatePresence } from 'framer-motion';
import Image from 'next/image';
import { resetPassword } from '@/store/slices/authSlice';
import { PasswordStrength } from '@/components/PasswordStrength';
import { AppDispatch } from '@/store/store';
import { Lock, Eye, EyeOff, AlertCircle, CheckCircle, ArrowLeft } from 'lucide-react';

function ResetPasswordForm() {
  const dispatch = useDispatch<AppDispatch>();
  const router = useRouter();
  const searchParams = useSearchParams();
  const token = searchParams.get('token') || '';

  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showNew, setShowNew] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [focusedField, setFocusedField] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);

  if (!token) {
    return (
      <div
        className="min-h-screen flex items-center justify-center px-6"
        style={{ background: 'linear-gradient(160deg, #060b18 0%, #0a1428 45%, #06101e 100%)' }}
      >
        <div className="rounded-2xl border border-destructive/20 bg-destructive/8 p-8 max-w-md w-full text-center">
          <AlertCircle className="w-12 h-12 text-destructive mx-auto mb-4" />
          <h2 className="text-xl font-bold text-white mb-2">Invalid reset link</h2>
          <p className="text-sm text-white/50 mb-6">This password reset link is invalid or has expired.</p>
          <Link href="/forgot-password" className="text-sm font-medium hover:opacity-80 transition-colors" style={{ color: '#00e5ff' }}>
            Request a new reset link
          </Link>
        </div>
      </div>
    );
  }

  const validate = (): string | null => {
    if (newPassword.length < 8) return 'Password must be at least 8 characters';
    if (!/[A-Z]/.test(newPassword)) return 'Password must contain an uppercase letter';
    if (!/[a-z]/.test(newPassword)) return 'Password must contain a lowercase letter';
    if (!/[0-9]/.test(newPassword)) return 'Password must contain a number';
    if (newPassword !== confirmPassword) return 'Passwords do not match';
    return null;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const validationError = validate();
    if (validationError) { setError(validationError); return; }
    setError('');
    setLoading(true);
    try {
      await dispatch(resetPassword({ token, newPassword })).unwrap();
      setSuccess(true);
      setTimeout(() => router.push('/login'), 3000);
    } catch (err) {
      setError(typeof err === 'string' ? err : 'Password reset failed. The link may have expired.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      className="min-h-screen flex items-center justify-center px-6 py-12"
      style={{ background: 'linear-gradient(160deg, #060b18 0%, #0a1428 45%, #06101e 100%)' }}
    >
      <svg className="absolute inset-0 w-full h-full" aria-hidden="true">
        <defs>
          <pattern id="rp-circuit" x="0" y="0" width="80" height="80" patternUnits="userSpaceOnUse">
            <line x1="0" y1="40" x2="32" y2="40" stroke="#00e5ff" strokeWidth="0.5" />
            <line x1="48" y1="40" x2="80" y2="40" stroke="#00e5ff" strokeWidth="0.5" />
            <line x1="40" y1="0" x2="40" y2="32" stroke="#00e5ff" strokeWidth="0.5" />
            <line x1="40" y1="48" x2="40" y2="80" stroke="#00e5ff" strokeWidth="0.5" />
            <circle cx="40" cy="40" r="4" fill="none" stroke="#00e5ff" strokeWidth="0.5" />
            <circle cx="40" cy="40" r="1.5" fill="#00e5ff" />
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill="url(#rp-circuit)" opacity="0.06" />
      </svg>

      <motion.div
        className="relative z-10 w-full max-w-[420px]"
        initial={{ opacity: 0, y: 24 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.5 }}
      >
        <div className="rounded-2xl border border-[#00e5ff]/10 bg-[#0d1525]/90 backdrop-blur-sm p-8 shadow-2xl">
          {/* Logo */}
          <div className="flex items-center gap-2.5 mb-8">
            <div className="relative">
              <div className="absolute inset-0 bg-[#00e5ff]/20 rounded-xl blur-sm" />
              <Image src="/icon.png" alt="SpaceIoT" width={32} height={32} className="relative w-8 h-8 rounded-xl object-contain" />
            </div>
            <span className="font-display font-bold text-xl text-white">Space<span style={{ color: '#00e5ff' }}>IoT</span></span>
          </div>

          <AnimatePresence mode="wait">
            {success ? (
              <motion.div key="success" initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} className="text-center py-4">
                <div className="inline-flex items-center justify-center w-16 h-16 rounded-2xl border border-emerald-500/20 bg-emerald-500/8 mb-5">
                  <CheckCircle className="w-7 h-7 text-emerald-400" />
                </div>
                <h2 className="text-xl font-bold text-white mb-3">Password reset!</h2>
                <p className="text-sm text-white/45 mb-6">
                  Your password has been reset successfully. Redirecting you to sign in…
                </p>
                <Link href="/login" className="text-sm font-medium hover:opacity-80 transition-colors" style={{ color: '#00e5ff' }}>
                  Sign in now
                </Link>
              </motion.div>
            ) : (
              <motion.div key="form" initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }}>
                <div className="text-center mb-8">
                  <div className="inline-flex items-center justify-center w-16 h-16 rounded-2xl border border-[#00e5ff]/20 bg-[#00e5ff]/5 mb-4">
                    <Lock className="w-7 h-7" style={{ color: '#00e5ff' }} />
                  </div>
                  <h1 className="text-2xl font-bold text-white mb-2">Set new password</h1>
                  <p className="text-sm text-white/45">Choose a strong password for your account.</p>
                </div>

                <AnimatePresence>
                  {error && (
                    <motion.div
                      className="flex items-center gap-2.5 px-4 py-3 bg-destructive/8 border border-destructive/20 text-destructive text-sm rounded-xl mb-5"
                      initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }}
                    >
                      <AlertCircle className="w-4 h-4 shrink-0" />
                      <span>{error}</span>
                    </motion.div>
                  )}
                </AnimatePresence>

                <form onSubmit={handleSubmit} className="space-y-4">
                  {/* New password */}
                  <div className="space-y-1.5">
                    <label className="text-xs font-semibold text-white/40 uppercase tracking-wide">New password</label>
                    <div className={`relative rounded-xl border transition-all duration-150 ${
                      focusedField === 'new'
                        ? 'border-[#00e5ff]/50 ring-4 ring-[#00e5ff]/6'
                        : 'border-white/10 hover:border-white/20'
                    }`}>
                      <Lock className={`absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 transition-colors ${focusedField === 'new' ? 'text-[#00e5ff]' : 'text-white/30'}`} />
                      <input
                        type={showNew ? 'text' : 'password'}
                        required
                        autoComplete="new-password"
                        placeholder="Min. 8 characters"
                        value={newPassword}
                        onChange={e => setNewPassword(e.target.value)}
                        onFocus={() => setFocusedField('new')}
                        onBlur={() => setFocusedField(null)}
                        className="w-full pl-10 pr-12 py-3 bg-transparent rounded-xl outline-none text-sm text-white placeholder:text-white/20"
                      />
                      <button type="button" onClick={() => setShowNew(s => !s)} className="absolute right-3 top-1/2 -translate-y-1/2 p-1 rounded-lg text-white/30 hover:text-white/60 transition-colors">
                        {showNew ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                    {newPassword && <div className="mt-2"><PasswordStrength password={newPassword} /></div>}
                  </div>

                  {/* Confirm password */}
                  <div className="space-y-1.5">
                    <label className="text-xs font-semibold text-white/40 uppercase tracking-wide">Confirm password</label>
                    <div className={`relative rounded-xl border transition-all duration-150 ${
                      focusedField === 'confirm'
                        ? 'border-[#00e5ff]/50 ring-4 ring-[#00e5ff]/6'
                        : 'border-white/10 hover:border-white/20'
                    }`}>
                      <Lock className={`absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 transition-colors ${focusedField === 'confirm' ? 'text-[#00e5ff]' : 'text-white/30'}`} />
                      <input
                        type={showConfirm ? 'text' : 'password'}
                        required
                        autoComplete="new-password"
                        placeholder="Repeat password"
                        value={confirmPassword}
                        onChange={e => setConfirmPassword(e.target.value)}
                        onFocus={() => setFocusedField('confirm')}
                        onBlur={() => setFocusedField(null)}
                        className="w-full pl-10 pr-12 py-3 bg-transparent rounded-xl outline-none text-sm text-white placeholder:text-white/20"
                      />
                      <button type="button" onClick={() => setShowConfirm(s => !s)} className="absolute right-3 top-1/2 -translate-y-1/2 p-1 rounded-lg text-white/30 hover:text-white/60 transition-colors">
                        {showConfirm ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                    {confirmPassword && newPassword && (
                      <p className={`text-xs mt-1.5 ${newPassword === confirmPassword ? 'text-emerald-400' : 'text-red-400'}`}>
                        {newPassword === confirmPassword ? '✓ Passwords match' : '✗ Passwords do not match'}
                      </p>
                    )}
                  </div>

                  <button
                    type="submit"
                    disabled={loading || !newPassword || !confirmPassword}
                    className="relative w-full py-3.5 mt-2 rounded-xl font-semibold text-sm text-white disabled:opacity-50 disabled:cursor-not-allowed transition-all duration-200 group overflow-hidden"
                    style={{ background: 'linear-gradient(135deg, #00b8d4 0%, #4f46e5 100%)' }}
                  >
                    <div className="absolute inset-0 bg-gradient-to-r from-transparent via-white/10 to-transparent -translate-x-full group-hover:translate-x-full transition-transform duration-700" />
                    <span className="relative z-10 flex items-center justify-center gap-2">
                      {loading ? (
                        <>
                          <motion.div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full" animate={{ rotate: 360 }} transition={{ duration: 0.8, repeat: Infinity, ease: 'linear' }} />
                          Resetting password…
                        </>
                      ) : 'Reset password'}
                    </span>
                  </button>
                </form>
              </motion.div>
            )}
          </AnimatePresence>

          <div className="mt-6 pt-5 border-t border-white/5 text-center">
            <Link href="/login" className="inline-flex items-center gap-1.5 text-xs text-white/30 hover:text-white/60 transition-colors">
              <ArrowLeft className="w-3.5 h-3.5" />
              Back to sign in
            </Link>
          </div>
        </div>

        <p className="text-center text-xs text-white/20 mt-6">© {new Date().getFullYear()} Space Autotech</p>
      </motion.div>
    </div>
  );
}

export default function ResetPasswordPage() {
  return (
    <Suspense fallback={null}>
      <ResetPasswordForm />
    </Suspense>
  );
}
