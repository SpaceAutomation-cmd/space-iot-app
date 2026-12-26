'use client';

/**
 * Dialogs of the /devices hub:
 *  - RegisterDeviceDialog: the ONE "Add Device" chooser. Lists only the categories the user may
 *    register (lib/deviceHub.ts registrationOptions) and hands the choice back to the page, which
 *    opens the existing flow for it.
 *  - ConfirmDeleteDialog: the one delete confirmation for every device kind: names the device,
 *    states the consequence, shows progress, and keeps the dialog open with the error on failure.
 * Both: role="dialog" / "alertdialog", focus moved in and trapped, Escape closes (not while a
 * delete is running), focus returns to the opener. React props only (no inline handlers in markup).
 */
import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import Link from 'next/link';
import { AlertTriangle, ChevronRight, Loader2, Trash2, X } from 'lucide-react';
import type { RegisterKind, RegisterOption } from '@/lib/deviceHub';

/** Focus in on open, Tab trapped, Escape → onEscape (read through a ref: no re-run per render). */
function useDialogFocus(boxRef: RefObject<HTMLElement | null>, onEscape: () => void, initial: string) {
  const escRef = useRef(onEscape);
  escRef.current = onEscape;
  useEffect(() => {
    const opener = document.activeElement;
    (boxRef.current?.querySelector<HTMLElement>(initial) ?? boxRef.current?.querySelector<HTMLElement>('button:not([disabled])'))?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); escRef.current(); return; }
      if (e.key !== 'Tab' || !boxRef.current) return;
      const f = [...boxRef.current.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled])')];
      if (!f.length) return;
      if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus(); }
      else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      if (opener instanceof HTMLElement) opener.focus();
    };
  }, [boxRef, initial]);
}

const OVERLAY = 'fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/60 backdrop-blur-sm';
const BOX = 'w-full sm:max-w-lg max-h-[90vh] flex flex-col bg-card rounded-t-2xl sm:rounded-2xl border border-border/50 shadow-2xl';

// ─── Add Device chooser ──────────────────────────────────────────────────────

export function RegisterDeviceDialog({ options, onPick, onClose }: {
  options: RegisterOption[]; onPick: (kind: RegisterKind) => void; onClose: () => void;
}) {
  const titleId = useId();
  const boxRef = useRef<HTMLDivElement>(null);
  useDialogFocus(boxRef, onClose, '[data-first-option]');
  const groups = (['Network devices', 'SCADA & field assets'] as const)
    .map((g) => ({ g, items: options.filter((o) => o.group === g) }))
    .filter((x) => x.items.length > 0);
  const firstAvailable = options.find((o) => o.available)?.kind;
  return (
    <div className={OVERLAY} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={boxRef} role="dialog" aria-modal="true" aria-labelledby={titleId} className={BOX}>
        <header className="flex items-start justify-between gap-3 p-5 border-b border-border/50">
          <div>
            <h2 id={titleId} className="text-base font-semibold text-foreground">Add a device</h2>
            <p className="text-xs text-muted-foreground mt-0.5">Choose what you are registering. Only the types your role and modules allow are listed.</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="p-1.5 rounded-lg hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </header>
        <div className="p-3 sm:p-4 overflow-y-auto space-y-4">
          {groups.length === 0 ? (
            <p className="py-8 text-sm text-muted-foreground text-center">
              Your account cannot register devices. Ask an administrator for access to a device module.
            </p>
          ) : groups.map(({ g, items }) => (
            <section key={g} aria-label={g}>
              <h3 className="px-2 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{g}</h3>
              <ul className="space-y-1">
                {items.map((o) => (
                  <li key={o.kind}>
                    {o.available ? (
                      o.flow === 'link' && o.href ? (
                        <Link href={o.href} data-first-option={o.kind === firstAvailable ? '' : undefined}
                          className="flex items-center gap-3 rounded-xl px-3 py-2.5 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                          <OptionText o={o} />
                        </Link>
                      ) : (
                        <button type="button" onClick={() => onPick(o.kind)} data-first-option={o.kind === firstAvailable ? '' : undefined}
                          className="w-full text-left flex items-center gap-3 rounded-xl px-3 py-2.5 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                          <OptionText o={o} />
                        </button>
                      )
                    ) : (
                      <div className="flex items-center gap-3 rounded-xl px-3 py-2.5 opacity-70" aria-disabled="true">
                        <span className="min-w-0 flex-1">
                          <span className="block text-sm font-medium text-foreground">{o.label}</span>
                          <span className="block text-xs text-amber-700 dark:text-amber-300">{o.reason}</span>
                        </span>
                        {o.href && <Link href={o.href} className="text-xs font-medium text-brand-700 dark:text-brand-300 hover:underline shrink-0">Set up</Link>}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}

function OptionText({ o }: { o: RegisterOption }) {
  return (
    <>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-foreground">{o.label}</span>
        <span className="block text-xs text-muted-foreground">{o.desc}</span>
      </span>
      <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" aria-hidden="true" />
    </>
  );
}

// ─── Delete confirmation ─────────────────────────────────────────────────────

export interface DeleteRequest {
  title: string;
  name: string;
  consequence: string;
  confirmLabel: string;
  /** Resolves to null on success, or an error message to show (the dialog stays open). */
  run: () => Promise<string | null>;
}

export function ConfirmDeleteDialog({ request, onDone, onCancel }: {
  request: DeleteRequest; onDone: () => void; onCancel: () => void;
}) {
  const titleId = useId();
  const descId = useId();
  const boxRef = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const cancel = () => { if (!busyRef.current) onCancel(); };
  useDialogFocus(boxRef, cancel, '[data-cancel]');

  const confirm = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    let message: string | null;
    try { message = await request.run(); } catch { message = 'The device could not be deleted. Try again.'; }
    busyRef.current = false;
    setBusy(false);
    if (message) setError(message); else onDone();
  };

  return (
    <div className={OVERLAY} onMouseDown={(e) => { if (e.target === e.currentTarget) cancel(); }}>
      <div ref={boxRef} role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={descId} aria-busy={busy || undefined}
        className={`${BOX} sm:max-w-md`}>
        <div className="p-5 space-y-3">
          <div className="flex items-start gap-3">
            <span className="grid place-items-center w-10 h-10 rounded-xl bg-red-500/10 text-red-600 dark:text-red-400 shrink-0" aria-hidden="true">
              <Trash2 className="w-5 h-5" />
            </span>
            <div className="min-w-0">
              <h2 id={titleId} className="text-base font-semibold text-foreground">{request.title}</h2>
              <p className="text-sm text-muted-foreground mt-0.5 break-words">
                Delete <span className="font-semibold text-foreground">{request.name}</span>?
              </p>
            </div>
          </div>
          <p id={descId} className="text-xs text-muted-foreground leading-relaxed">{request.consequence}</p>
          {error && (
            <p role="alert" className="flex gap-2 rounded-lg bg-red-500/10 ring-1 ring-inset ring-red-500/30 p-2.5 text-xs text-red-700 dark:text-red-300">
              <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />{error}
            </p>
          )}
        </div>
        <footer className="flex justify-end gap-2 p-4 border-t border-border/50">
          <button type="button" data-cancel onClick={cancel} disabled={busy}
            className="h-9 px-4 rounded-lg text-sm border border-border/60 hover:bg-muted disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            Cancel
          </button>
          <button type="button" onClick={() => void confirm()} disabled={busy}
            className="inline-flex items-center gap-2 h-9 px-4 rounded-lg text-sm font-semibold bg-destructive text-destructive-foreground hover:bg-destructive/90 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            {busy && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
            {busy ? 'Deleting…' : error ? 'Try again' : request.confirmLabel}
          </button>
        </footer>
      </div>
    </div>
  );
}
