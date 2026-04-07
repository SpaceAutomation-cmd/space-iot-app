'use client';

import React, { useRef, useState, useEffect, KeyboardEvent, ClipboardEvent } from 'react';

interface OtpInputProps {
  length?: number;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  autoFocus?: boolean;
}

export function OtpInput({ length = 6, value, onChange, disabled = false, autoFocus = true }: OtpInputProps) {
  const inputRefs = useRef<(HTMLInputElement | null)[]>([]);
  const [digits, setDigits] = useState<string[]>(Array(length).fill(''));

  // Sync internal digits when value prop changes externally (e.g. clear)
  useEffect(() => {
    const incoming = value.slice(0, length).split('');
    setDigits(Array(length).fill('').map((_, i) => incoming[i] || ''));
  }, [value, length]);

  // Auto-focus first input on mount
  useEffect(() => {
    if (autoFocus) inputRefs.current[0]?.focus();
  }, [autoFocus]);

  const notify = (next: string[]) => onChange(next.join(''));

  const handleChange = (index: number, char: string) => {
    // Only accept single digits
    const digit = char.replace(/\D/g, '').slice(-1);
    const next = [...digits];
    next[index] = digit;
    setDigits(next);
    notify(next);
    // Advance focus to next box
    if (digit && index < length - 1) {
      inputRefs.current[index + 1]?.focus();
    }
  };

  const handleKeyDown = (index: number, e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace') {
      if (digits[index]) {
        // Clear current
        const next = [...digits];
        next[index] = '';
        setDigits(next);
        notify(next);
      } else if (index > 0) {
        // Move back and clear previous
        const next = [...digits];
        next[index - 1] = '';
        setDigits(next);
        notify(next);
        inputRefs.current[index - 1]?.focus();
      }
    } else if (e.key === 'ArrowLeft' && index > 0) {
      inputRefs.current[index - 1]?.focus();
    } else if (e.key === 'ArrowRight' && index < length - 1) {
      inputRefs.current[index + 1]?.focus();
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLInputElement>) => {
    e.preventDefault();
    const pasted = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, length);
    if (!pasted) return;
    const next = Array(length).fill('').map((_, i) => pasted[i] || '');
    setDigits(next);
    notify(next);
    // Focus last filled box
    const lastIdx = Math.min(pasted.length, length - 1);
    inputRefs.current[lastIdx]?.focus();
  };

  const handleFocus = (index: number) => {
    // Select existing digit on focus for easy replacement
    inputRefs.current[index]?.select();
  };

  return (
    <div className="flex items-center gap-2.5 justify-center" role="group" aria-label="OTP input">
      {Array(length).fill(null).map((_, i) => (
        <input
          key={i}
          ref={el => { inputRefs.current[i] = el; }}
          type="text"
          inputMode="numeric"
          pattern="\d{1}"
          maxLength={1}
          value={digits[i]}
          disabled={disabled}
          aria-label={`Digit ${i + 1}`}
          onChange={e => handleChange(i, e.target.value)}
          onKeyDown={e => handleKeyDown(i, e)}
          onPaste={handlePaste}
          onFocus={() => handleFocus(i)}
          className={`w-12 h-14 text-center text-xl font-bold rounded-xl border transition-all duration-150 outline-none bg-background
            ${digits[i]
              ? 'border-[#00e5ff]/60 text-[#00e5ff] shadow-[0_0_0_1px_rgba(0,229,255,0.2)]'
              : 'border-border/60'
            }
            focus:border-[#00e5ff]/60 focus:ring-4 focus:ring-[#00e5ff]/8
            disabled:opacity-40 disabled:cursor-not-allowed
          `}
        />
      ))}
    </div>
  );
}
