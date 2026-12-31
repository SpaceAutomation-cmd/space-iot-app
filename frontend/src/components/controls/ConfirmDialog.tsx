'use client';

/** Confirmation dialogs for operating equipment (relays). */
import { ReactNode, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Loader2 } from 'lucide-react';

const reasonOf = (err: unknown) => (err as { message?: string } | null)?.message || 'The server did not answer. Try again.';

interface ConfirmDialogProps {
  title: string;
  confirmLabel: string;
  children: ReactNode;
  /** A rejected promise keeps the dialog open and shows its message. */
  onConfirm: () => Promise<unknown>;
  onClose: () => void;
  confirmDisabled?: boolean;
}

export function ConfirmDialog({ title, confirmLabel, children, onConfirm, onClose, confirmDisabled }: ConfirmDialogProps) {
  const titleId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { cancelRef.current?.focus(); }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const confirm = async () => {
    if (busy || confirmDisabled) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      onClose();
    } catch (err) {
      setError(reasonOf(err));
      setBusy(false);
    }
  };

  const dialog = (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm"
      onMouseDown={(e) => { e.stopPropagation(); if (e.target === e.currentTarget && !busy) onClose(); }}
    >
      <div role="alertdialog" aria-modal="true" aria-labelledby={titleId} className="w-full max-w-md rounded-2xl border border-border/50 bg-card text-foreground shadow-xl p-5 space-y-4 text-left">
        <h2 id={titleId} className="text-base font-semibold break-words">{title}</h2>
        <div className="text-sm space-y-3">{children}</div>
        {error && <p role="alert" className="text-sm text-red-700 dark:text-red-400 whitespace-pre-line">{error}</p>}
        <div className="flex justify-end gap-2">
          {/* Focus starts on Cancel: a stray Enter never operates equipment. */}
          <button ref={cancelRef} type="button" onClick={onClose} disabled={busy} className="px-4 py-2 text-sm font-medium rounded-xl border border-border/50 disabled:opacity-50">Cancel</button>
          <button type="button" onClick={() => { void confirm(); }} disabled={busy || confirmDisabled} className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-xl bg-primary-gradient text-white disabled:opacity-50">
            {busy && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />} {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
  // Console widgets sit in transformed grid items, which would trap a fixed overlay.
  return typeof document === 'undefined' ? dialog : createPortal(dialog, document.body);
}

/** "Turn ON all relays": relays have no time limit, so this only confirms. */
export function AllRelaysOnDialog({ deviceName, count, onConfirm, onClose }: {
  deviceName: string; count: number; onConfirm: () => Promise<unknown>; onClose: () => void;
}) {
  return (
    <ConfirmDialog title={`Turn ON all ${count} relays?`} confirmLabel="Turn all ON" onConfirm={onConfirm} onClose={onClose}>
      <p><span className="font-medium">{deviceName}</span>: every relay is switched ON together. Make sure it is safe on site.</p>
    </ConfirmDialog>
  );
}
