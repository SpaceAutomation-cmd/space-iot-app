'use client';

/**
 * Confirmation step for one digital-output command. Nothing is sent until the user confirms.
 * The backend re-checks role, ownership, CONTROLLER_COMMANDS_ENABLED, a live link and (Phase 2C)
 * every enabled interlock / permissive; a 202 means only "handed to the broker" — the tile changes
 * when the controller REPORTS the new state. A 409 INTERLOCK_BLOCKED lists the rules that blocked.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, Loader2, Power, ShieldAlert, X } from 'lucide-react';
import { issueControllerCommandApi } from '@/lib/controllerRegistryApi';
import { InterlockHit, hitsFromError } from '@/lib/controllerInterlocks';

export interface OutputCommandTarget {
  deviceId: string;
  controllerName: string;
  index: number;            // 0-based DO index
  tag: string | null;
  turnOn: boolean;
  feedbackDi?: number;
  /** Enabled interlock / permissive rules guarding this output for this action (count). */
  guardedBy?: number;
}

interface Props {
  target: OutputCommandTarget;
  onSent: (command: unknown) => void;
  onClose: () => void;
}

function requestId(): string {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  const b = new Uint8Array(16);
  c.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

export function OutputCommandDialog({ target, onSent, onClose }: Props) {
  const titleId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [blockedBy, setBlockedBy] = useState<InterlockHit[]>([]);
  const cancelRef = useRef<HTMLButtonElement>(null);
  // One request ID per dialog: a double-click or retry can never issue a second command.
  const rid = useRef(requestId());
  const code = `DO${target.index + 1}`;
  const label = target.tag ? `${target.tag} (${code})` : code;
  const action = target.turnOn ? 'ON' : 'OFF';

  useEffect(() => { cancelRef.current?.focus(); }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const send = async () => {
    setBusy(true);
    setError(null);
    setBlockedBy([]);
    const r = await issueControllerCommandApi(target.deviceId, code, target.turnOn ? 1 : 0, rid.current);
    setBusy(false);
    if (!r.ok) {
      if (r.code === 'INTERLOCK_BLOCKED') {
        const hits = hitsFromError(r.body);
        setBlockedBy(hits);
        if (hits.length) { setError(null); return; }
      }
      setError(r.message);
      return;
    }
    onSent(r.data.command);
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div role="alertdialog" aria-modal="true" aria-labelledby={titleId} className="w-full max-w-md rounded-2xl border border-border/50 bg-card/95 shadow-xl p-5 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <h2 id={titleId} className="flex items-center gap-2 text-base font-semibold">
            <Power className="w-4 h-4 text-brand-600 dark:text-brand-400" aria-hidden="true" />
            Turn {label} {action}?
          </h2>
          <button type="button" onClick={onClose} disabled={busy} aria-label="Cancel" className="p-1 rounded-lg hover:bg-slate-500/10 disabled:opacity-50">
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <dl className="text-sm space-y-1">
          <div className="flex justify-between gap-4"><dt className="text-muted-foreground">Controller</dt><dd className="font-medium text-right break-words">{target.controllerName}</dd></div>
          <div className="flex justify-between gap-4"><dt className="text-muted-foreground">Output</dt><dd className="font-medium text-right">{label}</dd></div>
          <div className="flex justify-between gap-4"><dt className="text-muted-foreground">Requested state</dt><dd className="font-bold">{action}</dd></div>
        </dl>

        <div className="flex gap-2 px-3 py-2.5 rounded-xl border border-amber-500/25 bg-amber-500/5 text-xs text-amber-800 dark:text-amber-300">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <p>
            This switches a physical output on site. Make sure it is safe to do so.
            The change is shown as done only when the controller reports it
            {target.feedbackDi ? `, and the equipment as running only when DI${target.feedbackDi} confirms it` : ''}.
          </p>
        </div>

        {!!target.guardedBy && blockedBy.length === 0 && (
          <p className="flex items-start gap-2 text-xs text-muted-foreground">
            <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
            {target.guardedBy} interlock rule{target.guardedBy === 1 ? '' : 's'} guard{target.guardedBy === 1 ? 's' : ''} this action. The server checks {target.guardedBy === 1 ? 'it' : 'them'} again against live data before sending.
          </p>
        )}
        {blockedBy.length > 0 && (
          <div role="alert" className="rounded-xl border border-red-500/30 bg-red-500/5 px-3 py-2.5 text-sm text-red-800 dark:text-red-300">
            <p className="flex items-center gap-2 font-semibold"><ShieldAlert className="w-4 h-4 shrink-0" aria-hidden="true" /> Not sent — blocked by {blockedBy.length === 1 ? 'an interlock' : `${blockedBy.length} interlocks`}</p>
            <ul className="mt-1.5 space-y-1 text-xs">
              {blockedBy.map((h) => (
                <li key={h.id} className="break-words">
                  <span className="font-medium">{h.reason}</span>
                  <span className="block text-muted-foreground">{h.failSafe ? `${h.observed} — blocked for safety until live data is available` : `${h.condition} (now ${h.observed})`}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {error && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</p>}

        <div className="flex justify-end gap-2">
          {/* Initial focus is on Cancel: a stray Enter never operates equipment. */}
          <button ref={cancelRef} type="button" onClick={onClose} disabled={busy} className="px-4 py-2 text-sm font-medium rounded-xl border border-border/50 disabled:opacity-50">Cancel</button>
          <button
            type="button"
            onClick={send}
            disabled={busy || blockedBy.length > 0}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-xl bg-gradient-to-r from-brand-500 to-cyan-500 text-white disabled:opacity-50"
          >
            {busy && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />} Turn {action}
          </button>
        </div>
      </div>
    </div>
  );
}
