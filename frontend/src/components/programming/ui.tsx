'use client';

import { useEffect, useId, useRef } from 'react';
import type { ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, Info } from 'lucide-react';

export const FIELD = 'h-10 w-full min-w-0 rounded-lg border border-border bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 disabled:cursor-not-allowed disabled:opacity-60';
const BUTTON = 'inline-flex min-h-10 items-center justify-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50';
export const PRIMARY = `${BUTTON} btn-primary bg-primary text-primary-foreground`;
export const SECONDARY = `${BUTTON} border border-border bg-card text-foreground hover:bg-secondary`;
export const DANGER = `${BUTTON} bg-red-700 text-white hover:bg-red-800`;

/** Label + control + hint / error. The control gets its id and description through `children`. */
export function Field({ label, hint, error, children }: {
  label: string;
  hint?: string;
  error?: string | null;
  children: (props: { id: string; 'aria-describedby': string | undefined; 'aria-invalid': boolean | undefined }) => ReactNode;
}) {
  const id = useId();
  const note = error || hint;
  return (
    <div className="min-w-0 space-y-1.5">
      <label htmlFor={id} className="block text-xs font-semibold text-foreground">{label}</label>
      {children({ id, 'aria-describedby': note ? `${id}-note` : undefined, 'aria-invalid': error ? true : undefined })}
      {note && <p id={`${id}-note`} className={`text-xs ${error ? 'font-medium text-red-700 dark:text-red-300' : 'text-muted-foreground'}`}>{note}</p>}
    </div>
  );
}

/** One choice of a radio group, as a large target. */
export function RadioCard({ name, checked, disabled = false, title, text, icon: Icon, onSelect }: {
  name: string; checked: boolean; disabled?: boolean; title: string; text: string; icon?: React.ElementType; onSelect: () => void;
}) {
  return (
    <label className={`flex min-w-0 gap-3 rounded-xl border p-4 focus-within:ring-2 focus-within:ring-brand-500 ${
      checked ? 'border-brand-500 bg-brand-500/10' : 'border-border/60 bg-card'} ${disabled ? 'cursor-not-allowed' : 'cursor-pointer hover:border-brand-500/60'}`}>
      <input type="radio" name={name} className="mt-1 shrink-0 accent-brand-600" checked={checked} disabled={disabled} onChange={onSelect} />
      <span className="min-w-0">
        <span className="flex items-center gap-2 text-sm font-semibold text-foreground">{Icon && <Icon className="h-4 w-4 text-brand-600 dark:text-brand-400" aria-hidden="true" />}{title}</span>
        <span className="mt-1 block text-sm text-muted-foreground">{text}</span>
      </span>
    </label>
  );
}

const TONES = {
  info: { box: 'border-brand-500/30 bg-brand-500/10', icon: Info, color: 'text-brand-700 dark:text-brand-300' },
  success: { box: 'border-emerald-500/30 bg-emerald-500/10', icon: CheckCircle2, color: 'text-emerald-700 dark:text-emerald-300' },
  warning: { box: 'border-amber-500/40 bg-amber-500/10', icon: AlertTriangle, color: 'text-amber-800 dark:text-amber-300' },
  error: { box: 'border-red-500/40 bg-red-500/10', icon: AlertTriangle, color: 'text-red-700 dark:text-red-300' },
} as const;
export type NoticeTone = keyof typeof TONES;

export function Notice({ tone, children }: { tone: NoticeTone; children: ReactNode }) {
  const { box, icon: Icon, color } = TONES[tone];
  return (
    <div role={tone === 'error' ? 'alert' : 'status'} className={`flex items-start gap-2.5 rounded-lg border p-3 text-sm text-foreground ${box}`}>
      <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${color}`} aria-hidden="true" />
      <div className="min-w-0 break-words">{children}</div>
    </div>
  );
}

const STATE_CLASS = {
  on: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  off: 'border-border bg-secondary/60 text-foreground',
  unknown: 'border-dashed border-border bg-transparent text-muted-foreground',
};
/** ON / OFF / — (no current reading). */
export function StateChip({ value, on = 'ON', off = 'OFF' }: { value: boolean | null; on?: string; off?: string }) {
  const cls = value === null ? STATE_CLASS.unknown : value ? STATE_CLASS.on : STATE_CLASS.off;
  return (
    <span className={`relative inline-flex min-w-11 items-center justify-center rounded-md border px-2 py-0.5 text-xs font-semibold ${cls}`}>
      {value === null ? <><span aria-hidden="true">—</span><span className="sr-only">Unknown</span></> : value ? on : off}
    </span>
  );
}

export interface ConfirmRequest { title: string; body: string; action: string; danger?: boolean; onConfirm: () => void }

export function ConfirmDialog({ request, onClose }: { request: ConfirmRequest; onClose: () => void }) {
  const id = useId();
  const cancel = useRef<HTMLButtonElement>(null);
  const confirm = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const before = document.activeElement;
    cancel.current?.focus();
    return () => { if (before instanceof HTMLElement) before.focus(); };
  }, []);
  return (
    <div
      className="fixed inset-0 z-[100] !m-0 flex items-center justify-center bg-slate-900/60 p-4"
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
        if (e.key === 'Tab') {   // two buttons: Tab moves between them and stays in the dialog
          e.preventDefault();
          (document.activeElement === cancel.current ? confirm : cancel).current?.focus();
        }
      }}
    >
      <div role="alertdialog" aria-modal="true" aria-labelledby={`${id}-t`} aria-describedby={`${id}-b`} className="w-full max-w-md rounded-xl border border-border bg-card p-5 shadow-xl">
        <h2 id={`${id}-t`} className="text-base font-semibold text-foreground">{request.title}</h2>
        <p id={`${id}-b`} className="mt-2 text-sm text-muted-foreground">{request.body}</p>
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button ref={cancel} type="button" className={SECONDARY} onClick={onClose}>Cancel</button>
          <button ref={confirm} type="button" className={request.danger ? DANGER : PRIMARY} onClick={() => { onClose(); request.onConfirm(); }}>{request.action}</button>
        </div>
      </div>
    </div>
  );
}
