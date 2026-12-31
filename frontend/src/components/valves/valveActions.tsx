'use client';

/**
 * Valve operation shared by the SCADA page, the manifold page and the console widgets:
 *  - ON always asks for a time first (valveStatus.ts limits); OFF is sent at once, without a dialog;
 *  - a refused ON keeps the dialog open with the server's reason;
 *  - "Checked on site, valve is closed" clears an OFF the board never confirmed. It sends no command.
 */
import { ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useDispatch } from 'react-redux';
import { AlertTriangle, Loader2, Power, PowerOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { AppDispatch } from '@/store/store';
import { confirmValveClosed, sendValveCommand } from '@/store/slices/manifoldSlice';
import { DEFAULT_ON_MINUTES, MAX_ON_MINUTES, NamedValve, ValveOpState, offOverdue, parseOnMinutes, valveName } from '@/lib/valveStatus';

export type ActionValve = NamedValve & { _id: string; operationalData: ValveOpState };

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

export function ValveOnDialog({ names, onConfirm, onClose }: { names: string[]; onConfirm: (durationSec: number) => Promise<unknown>; onClose: () => void }) {
  const inputId = useId();
  const [minutes, setMinutes] = useState(String(DEFAULT_ON_MINUTES));
  const parsed = parseOnMinutes(minutes);
  const invalid = 'error' in parsed;
  return (
    <ConfirmDialog
      title={names.length === 1 ? `Turn ON ${names[0]}?` : `Turn ON ${names.length} valves?`}
      confirmLabel="Turn ON"
      confirmDisabled={invalid}
      onConfirm={async () => { if (!invalid) await onConfirm(parsed.sec); }}
      onClose={onClose}
    >
      {names.length > 1 && <p className="text-muted-foreground">{names.join(', ')}</p>}
      <div className="space-y-2">
        <label htmlFor={inputId} className="block font-medium">Turn OFF again after (minutes)</label>
        <input
          id={inputId}
          type="number"
          inputMode="numeric"
          min={1}
          max={MAX_ON_MINUTES}
          step={1}
          value={minutes}
          onChange={(e) => setMinutes(e.target.value)}
          aria-invalid={invalid}
          className="w-full px-3 py-2 rounded-xl border border-border/60 bg-background"
        />
        <div className="flex flex-wrap gap-2">
          {[15, 30, 60, 120, 240].map((m) => (
            <button key={m} type="button" onClick={() => setMinutes(String(m))} className="px-2.5 py-1 rounded-lg border border-border/60 text-xs hover:bg-muted/40">
              {m < 60 ? `${m} min` : `${m / 60} h`}
            </button>
          ))}
        </div>
        {invalid
          ? <p role="alert" className="text-xs text-red-700 dark:text-red-400">{parsed.error}</p>
          : <p className="text-xs text-muted-foreground">The longest time is 4 hours, counted from the first ON.</p>}
      </div>
    </ConfirmDialog>
  );
}

export function SiteCheckDialog({ name, onConfirm, onClose }: { name: string; onConfirm: () => Promise<unknown>; onClose: () => void }) {
  return (
    <ConfirmDialog title={`Checked on site: is ${name} closed?`} confirmLabel="Yes, valve is closed" onConfirm={onConfirm} onClose={onClose}>
      <p>Confirm only if someone has looked at this valve and it is closed.</p>
      <p className="text-muted-foreground">
        This stops the repeated OFF commands and allows ON and delete again. It sends no command to the valve.
        Your name and the time are saved in the activity log.
      </p>
    </ConfirmDialog>
  );
}

/** ON / OFF / site check for the valves of one manifold. Render `dialogs` once in the page. */
export function useValveActions(canControl: boolean) {
  const dispatch = useDispatch<AppDispatch>();
  const [onTargets, setOnTargets] = useState<ActionValve[] | null>(null);
  const [checkTarget, setCheckTarget] = useState<ActionValve | null>(null);

  const askOn = useCallback((valves: ActionValve[]) => { if (canControl && valves.length > 0) setOnTargets(valves); }, [canControl]);
  const askSiteCheck = useCallback((valve: ActionValve) => { if (canControl) setCheckTarget(valve); }, [canControl]);
  const sendOff = useCallback(async (valves: ActionValve[]) => {
    if (canControl) await Promise.all(valves.map((v) => dispatch(sendValveCommand({ valveId: v._id, action: 'OFF' }))));
  }, [canControl, dispatch]);

  const turnOn = async (durationSec: number) => {
    const targets = onTargets ?? [];
    const results = await Promise.allSettled(targets.map((v) => dispatch(sendValveCommand({ valveId: v._id, action: 'ON', durationSec })).unwrap()));
    const failed = targets.flatMap((valve, i) => {
      const r = results[i];
      return r.status === 'rejected' ? [{ valve, reason: reasonOf(r.reason) }] : [];
    });
    if (failed.length === 0) return;
    setOnTargets(failed.map((f) => f.valve));   // a second try goes only to these
    throw new Error(failed.map((f) => `${valveName(f.valve)}: ${f.reason}`).join('\n'));
  };

  const closeOn = useCallback(() => setOnTargets(null), []);
  const closeCheck = useCallback(() => setCheckTarget(null), []);
  const dialogs = (
    <>
      {onTargets && <ValveOnDialog names={onTargets.map(valveName)} onConfirm={turnOn} onClose={closeOn} />}
      {checkTarget && (
        <SiteCheckDialog
          name={valveName(checkTarget)}
          onConfirm={() => dispatch(confirmValveClosed(checkTarget._id)).unwrap()}
          onClose={closeCheck}
        />
      )}
    </>
  );
  return { askOn, askSiteCheck, sendOff, dialogs };
}

/** ON / OFF of one valve. OFF is there in every mode; `showOn` is false in AUTO, where the server refuses ON. */
export function ValveButtons({ canControl, showOn, onDisabled, onOn, onOff }: {
  canControl: boolean; showOn: boolean; onDisabled: boolean; onOn: () => void; onOff: () => void;
}) {
  return (
    <div className={`grid gap-1.5 ${showOn ? 'grid-cols-2' : 'grid-cols-1'}`}>
      {showOn && (
        <Button
          size="sm"
          onClick={onOn}
          disabled={!canControl || onDisabled}
          className="h-8 bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-40"
          title="Asks how long the valve stays ON"
        >
          <Power className="mr-1 h-3 w-3" />
          ON
        </Button>
      )}
      <Button
        size="sm"
        variant="outline"
        onClick={onOff}
        // Always available: the shown status or online state can be wrong.
        disabled={!canControl}
        className="h-8 disabled:opacity-40"
        title="Turns the valve OFF at once"
      >
        <PowerOff className="mr-1 h-3 w-3" />
        OFF
      </Button>
    </div>
  );
}

/** Red alarm on top of the page for every valve whose OFF was never confirmed. */
export function OffNotConfirmedAlarm({ valves, manifoldName, canControl, onSiteCheck }: {
  valves: ActionValve[]; manifoldName: string; canControl: boolean; onSiteCheck: (valve: ActionValve) => void;
}) {
  const open = valves.filter((v) => v.operationalData.offPendingSince && v.operationalData.offAlarmAt);
  if (open.length === 0) return null;
  return (
    <div role="alert" className="rounded-xl border-2 border-red-500/60 bg-red-500/10 p-4 space-y-3">
      <p className="flex items-center gap-2 font-bold text-red-700 dark:text-red-400">
        <AlertTriangle className="h-5 w-5 shrink-0" aria-hidden="true" /> OFF not confirmed
      </p>
      {open.map((v) => (
        <div key={v._id} className="flex flex-wrap items-center justify-between gap-3 text-sm">
          <p>
            <span className="font-semibold">{valveName(v)}</span> on {manifoldName}: OFF was sent, but the board did not confirm it.
            The valve may still be ON. Check it on site.
          </p>
          {canControl && <SiteCheckButton onClick={() => onSiteCheck(v)} />}
        </div>
      ))}
    </div>
  );
}

function SiteCheckButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="px-3 py-1.5 rounded-lg border border-red-500/50 text-xs font-semibold text-red-700 dark:text-red-400 hover:bg-red-500/10">
      Checked on site, valve is closed
    </button>
  );
}

/** Small note on a valve card while its OFF is not confirmed. */
export function OffPendingNote({ valve, canControl, onSiteCheck }: { valve: ActionValve; canControl: boolean; onSiteCheck: (valve: ActionValve) => void }) {
  if (!offOverdue(valve.operationalData)) return null;
  return (
    <div className="rounded-lg border border-red-500/40 bg-red-500/5 p-2 space-y-1.5 text-xs">
      <p className="text-red-700 dark:text-red-400">OFF sent, not confirmed by the board. The valve may still be ON.</p>
      {canControl && <SiteCheckButton onClick={() => onSiteCheck(valve)} />}
    </div>
  );
}
