'use client';

/**
 * Arm provisioning and Reset Provisioning dialogs (engineer / admin / super_admin; the backend
 * enforces roles and audits both). Reset revokes the current MQTT credential, closes the live
 * session and opens a re-provisioning window; hardware identifiers can be updated for a board swap.
 */
import { useEffect, useId, useState } from 'react';
import { AlertTriangle, Loader2, Rocket, RotateCcw, X } from 'lucide-react';
import { ARM_MAX_MINUTES, normalizeIccid, normalizeMac } from '@/lib/provisioning';
import { armProvisioningApi, resetProvisioningApi } from '@/lib/provisioningApi';

export interface ProvisioningTarget {
  id: string; name: string; assetId: string | null;
  imei: string | null; macAddress: string | null; simIccid: string | null;
  recoveryRequestedAt: string | null;
}

const inputCls = 'w-full min-w-0 px-2.5 py-1.5 text-sm bg-card/80 border border-border/50 rounded-lg outline-none focus:border-brand-500/40 aria-[invalid=true]:border-red-500/60';
const ARM_CHOICES = [15, 30, 60, 240, 1440];

function Shell({ title, icon: Icon, busy, onClose, children }: { title: string; icon: React.ElementType; busy: boolean; onClose: () => void; children: React.ReactNode }) {
  const titleId = useId();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-labelledby={titleId} className="w-full max-w-md rounded-2xl border border-border/50 bg-card/95 shadow-xl p-5 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <h2 id={titleId} className="flex items-center gap-2 text-base font-semibold"><Icon className="w-4 h-4 text-brand-600 dark:text-brand-400" aria-hidden="true" /> {title}</h2>
          <button type="button" onClick={onClose} disabled={busy} aria-label="Close" className="p-1 rounded-lg hover:bg-muted/50"><X className="w-4 h-4" /></button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function ArmProvisioningDialog({ target, onClose, onDone }: { target: ProvisioningTarget; onClose: () => void; onDone: (msg: string) => void }) {
  const [minutes, setMinutes] = useState(30);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const arm = async () => {
    setBusy(true); setError(null);
    const r = await armProvisioningApi(target.id, minutes);
    setBusy(false);
    if (!r.ok) { setError(r.message); return; }
    onDone(`${target.name} armed until ${new Date(r.data.provisioningArmedUntil).toLocaleTimeString()}.`);
  };
  return (
    <Shell title={`Arm provisioning — ${target.name}`} icon={Rocket} busy={busy} onClose={onClose}>
      <p className="text-sm text-muted-foreground">While armed, this controller (IMEI {target.imei ?? '—'}{target.macAddress ? `, MAC ${target.macAddress}` : ''}) may fetch its MQTT credentials once with a valid batch token. The window closes by itself.</p>
      <label className="block"><span className="block text-[11px] text-muted-foreground mb-0.5">Arming window</span>
        <select className={`${inputCls} dark:[color-scheme:dark]`} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>
          {ARM_CHOICES.filter((m) => m <= ARM_MAX_MINUTES).map((m) => <option key={m} value={m}>{m < 60 ? `${m} minutes` : m === 1440 ? '24 hours' : `${m / 60} hours`}</option>)}
        </select></label>
      {error && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onClose} disabled={busy} className="px-4 py-2 text-sm rounded-xl border border-border/50">Cancel</button>
        <button type="button" onClick={arm} disabled={busy} className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-xl bg-gradient-to-r from-brand-500 to-cyan-500 text-white disabled:opacity-50">
          {busy && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />} Arm
        </button>
      </div>
    </Shell>
  );
}

export function ResetProvisioningDialog({ target, onClose, onDone }: { target: ProvisioningTarget; onClose: () => void; onDone: (msg: string) => void }) {
  const [reason, setReason] = useState(target.recoveryRequestedAt ? 'Controller lost its stored credentials (recovery requested)' : '');
  const [swap, setSwap] = useState(false);
  const [mac, setMac] = useState('');
  const [imei, setImei] = useState('');
  const [iccid, setIccid] = useState('');
  const [minutes, setMinutes] = useState(30);
  const [confirmText, setConfirmText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const expected = target.assetId ?? target.name;
  const macErr = swap && mac.trim() && !normalizeMac(mac) ? 'Not a MAC address' : null;
  const iccidErr = swap && iccid.trim() && !normalizeIccid(iccid) ? '18–22 digits' : null;
  const imeiErr = swap && imei.trim() && !/^\d{15}$/.test(imei.trim()) ? '15 digits' : null;
  const ok = reason.trim().length >= 3 && confirmText.trim() === expected && !macErr && !iccidErr && !imeiErr;

  const reset = async () => {
    setBusy(true); setError(null);
    const r = await resetProvisioningApi(target.id, {
      reason: reason.trim(), armMinutes: minutes,
      ...(swap && mac.trim() ? { macAddress: mac.trim() } : {}), ...(swap && imei.trim() ? { imei: imei.trim() } : {}), ...(swap && iccid.trim() ? { simIccid: iccid.trim() } : {}),
    });
    setBusy(false);
    if (!r.ok) { setError(r.message); return; }
    onDone(`${target.name}: credentials revoked${r.data.sessionClosed ? ', live session closed' : ''}; re-provisioning armed until ${new Date(r.data.provisioningArmedUntil).toLocaleTimeString()}.`);
  };

  return (
    <Shell title={`Reset provisioning — ${target.name}`} icon={RotateCcw} busy={busy} onClose={onClose}>
      <div className="flex gap-2 px-3 py-2.5 rounded-xl border border-amber-500/30 bg-amber-500/5 text-xs text-amber-800 dark:text-amber-300">
        <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
        <p>The current MQTT password stops working now and any live session is closed. The controller reconnects only after it bootstraps again within the window (or after manual credentials are issued).</p>
      </div>
      {target.recoveryRequestedAt && <p className="text-xs text-red-700 dark:text-red-400">Recovery requested by the device on {new Date(target.recoveryRequestedAt).toLocaleString()}.</p>}
      <label className="block"><span className="block text-[11px] text-muted-foreground mb-0.5">Reason (recorded in the audit log)</span>
        <input className={inputCls} value={reason} onChange={(e) => setReason(e.target.value)} aria-invalid={reason.trim().length > 0 && reason.trim().length < 3} /></label>
      <label className="inline-flex items-center gap-2 text-sm"><input type="checkbox" checked={swap} onChange={(e) => setSwap(e.target.checked)} /> Hardware was swapped (new board, modem or SIM)</label>
      {swap && (
        <div className="grid grid-cols-1 gap-2">
          <label className="block"><span className="block text-[11px] text-muted-foreground mb-0.5">New ESP32 MAC (current {target.macAddress ?? 'not set'})</span>
            <input className={`${inputCls} font-mono`} value={mac} onChange={(e) => setMac(e.target.value)} aria-invalid={!!macErr} />{macErr && <span className="text-[11px] text-red-700">{macErr}</span>}</label>
          <label className="block"><span className="block text-[11px] text-muted-foreground mb-0.5">New modem IMEI (current {target.imei ?? '—'})</span>
            <input className={`${inputCls} font-mono`} value={imei} onChange={(e) => setImei(e.target.value)} aria-invalid={!!imeiErr} />{imeiErr && <span className="text-[11px] text-red-700">{imeiErr}</span>}</label>
          <label className="block"><span className="block text-[11px] text-muted-foreground mb-0.5">New SIM ICCID (current {target.simIccid ?? 'not set'})</span>
            <input className={`${inputCls} font-mono`} value={iccid} onChange={(e) => setIccid(e.target.value)} aria-invalid={!!iccidErr} />{iccidErr && <span className="text-[11px] text-red-700">{iccidErr}</span>}</label>
        </div>
      )}
      <label className="block"><span className="block text-[11px] text-muted-foreground mb-0.5">Re-provisioning window</span>
        <select className={`${inputCls} dark:[color-scheme:dark]`} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>
          {ARM_CHOICES.map((m) => <option key={m} value={m}>{m < 60 ? `${m} minutes` : m === 1440 ? '24 hours' : `${m / 60} hours`}</option>)}
        </select></label>
      <label className="block"><span className="block text-[11px] text-muted-foreground mb-0.5">Type <span className="font-mono text-foreground">{expected}</span> to confirm</span>
        <input className={`${inputCls} font-mono`} value={confirmText} onChange={(e) => setConfirmText(e.target.value)} /></label>
      {error && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onClose} disabled={busy} className="px-4 py-2 text-sm rounded-xl border border-border/50">Cancel</button>
        <button type="button" onClick={reset} disabled={busy || !ok} className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-xl bg-red-600 text-white disabled:opacity-50">
          {busy && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />} Revoke &amp; re-arm
        </button>
      </div>
    </Shell>
  );
}
