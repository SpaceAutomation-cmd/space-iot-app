'use client';

import React, { useState } from 'react';
import { useDispatch } from 'react-redux';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { motion, AnimatePresence } from 'framer-motion';
import { forgotPassword } from '@/store/slices/authSlice';
import { AppDispatch } from '@/store/store';
import Image from 'next/image';
import { Mail, AlertCircle, CheckCircle, ArrowLeft, KeyRound } from 'lucide-react';

export default function ForgotPasswordPage() {
  const dispatch = useDispatch<AppDispatch>();
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);
  const [focused, setFocused] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim()) { setError('Please enter your email address'); return; }
    setError('');
    setLoading(true);
    try {
      await dispatch(forgotPassword({ email: email.trim() })).unwrap();
      setSuccess(true);
    } catch (err) {
      setError(typeof err === 'string' ? err : 'Something went wrong. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      className="min-h-screen flex items-center justify-center px-6 py-12"
      style={{ background: 'linear-gradient(160deg, #060b18 0%, #0a1428 45%, #06101e 100%)' }}
    >
      {/* Background pattern */}
      <svg className="absolute inset-0 w-full h-full" aria-hidden="true">
        <defs>
          <pattern id="fp-circuit" x="0" y="0" width="80" height="80" patternUnits="userSpaceOnUse">
            <line x1="0" y1="40" x2="32" y2="40" stroke="#00e5ff" strokeWidth="0.5" />
            <line x1="48" y1="40" x2="80" y2="40" stroke="#00e5ff" strokeWidth="0.5" />
            <line x1="40" y1="0" x2="40" y2="32" stroke="#00e5ff" strokeWidth="0.5" />
            <line x1="40" y1="48" x2="40" y2="80" stroke="#00e5ff" strokeWidth="0.5" />
            <circle cx="40" cy="40" r="4" fill="none" stroke="#00e5ff" strokeWidth="0.5" />
            <circle cx="40" cy="40" r="1.5" fill="#00e5ff" />
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill="url(#fp-circuit)" opacity="0.06" />
      </svg>

      <motion.div
        className="relative z-10 w-full max-w-[420px]"
        initial={{ opacity: 0, y: 24 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.5 }}
      >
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

          <AnimatePresence mode="wait">
            {success ? (
              <motion.div
                key="success"
                initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }}
                className="text-center py-4"
              >
                <div className="inline-flex items-center justify-center w-16 h-16 rounded-2xl border border-emerald-500/20 bg-emerald-500/8 mb-5">
                  <CheckCircle className="w-7 h-7 text-emerald-400" />
                </div>
                <h2 className="text-xl font-bold text-white mb-3">Check your email</h2>
                <p className="text-sm text-white/45 leading-relaxed mb-1">
                  We&apos;ve sent a password reset link to
                </p>
                <p className="text-sm font-semibold mb-6" style={{ color: '#00e5ff' }}>{email}</p>
                <p className="text-xs text-white/30 leading-relaxed mb-8">
                  The link expires in 1 hour. Check your spam folder if you don&apos;t see it.
                </p>
                <button
                  onClick={() => { setSuccess(false); setEmail(''); }}
                  className="text-sm font-medium transition-colors hover:opacity-80"
                  style={{ color: '#00e5ff' }}
                >
                  Send to a different email
                </button>
              </motion.div>
            ) : (
              <motion.div key="form" initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }}>
                {/* Icon + title */}
                <div className="text-center mb-8">
                  <div className="inline-flex items-center justify-center w-16 h-16 rounded-2xl border border-[#00e5ff]/20 bg-[#00e5ff]/5 mb-4">
                    <KeyRound className="w-7 h-7" style={{ color: '#00e5ff' }} />
                  </div>
                  <h1 className="text-2xl font-bold text-white mb-2">Forgot password?</h1>
                  <p className="text-sm text-white/45 leading-relaxed">
                    Enter the email address associated with your account and we&apos;ll send you a reset link.
                  </p>
                </div>

                {/* Error */}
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

                <form onSubmit={handleSubmit} className="space-y-5">
                  <div className="space-y-1.5">
                    <label className="text-xs font-semibold text-white/40 uppercase tracking-wide">Email address</label>
                    <div className={`relative rounded-xl border transition-all duration-150 ${
                      focused
                        ? 'border-[#00e5ff]/50 ring-4 ring-[#00e5ff]/6'
                        : 'border-white/10 hover:border-white/20'
                    }`}>
                      <Mail className={`absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 transition-colors ${
                        focused ? 'text-[#00e5ff]' : 'text-white/30'
                      }`} />
                      <input
                        type="email"
                        required
                        autoComplete="email"
                        placeholder="you@company.com"
                        value={email}
                        onChange={e => setEmail(e.target.value)}
                        onFocus={() => setFocused(true)}
                        onBlur={() => setFocused(false)}
                        className="w-full pl-10 pr-4 py-3 bg-transparent rounded-xl outline-none text-sm text-white placeholder:text-white/20"
                      />
                    </div>
                  </div>

                  <button
                    type="submit"
                    disabled={loading || !email.trim()}
                    className="relative w-full py-3.5 rounded-xl font-semibold text-sm text-white disabled:opacity-50 disabled:cursor-not-allowed transition-all duration-200 group overflow-hidden"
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
                          Sending reset link…
                        </>
                      ) : (
                        'Send reset link'
                      )}
                    </span>
                  </button>
                </form>
              </motion.div>
            )}
          </AnimatePresence>

          {/* Back to login */}
          <div className="mt-6 pt-5 border-t border-white/5 text-center">
            <Link
              href="/login"
              className="inline-flex items-center gap-1.5 text-xs text-white/30 hover:text-white/60 transition-colors"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              Back to sign in
            </Link>
          </div>
        </div>

        <p className="text-center text-xs text-white/20 mt-6">
          © {new Date().getFullYear()} Space Autotech
        </p>
      </motion.div>
    </div>
  );
}
