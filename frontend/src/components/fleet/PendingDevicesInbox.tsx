'use client';

/**
 * Plug & Approve — "Pending devices" inbox (engineer / admin / super_admin; the backend enforces
 * roles and scope, and audits every decision).
 *
 * A controller flashed with a batch-token config.h that is not registered yet shows up here while
 * it retries every ~60 s. "Approve & Connect" registers it with the identifiers it reported (IMEI,
 * MAC, ICCID and board profile are locked) and arms it, so its next retry fetches credentials.
 * Nothing secret is shown or stored here.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useDispatch, useSelector } from 'react-redux';
import { AlertTriangle, CheckCircle2, Inbox, Loader2, PlugZap, Radio, RefreshCw, ShieldAlert, X, XCircle } from 'lucide-react';
import type { AppDispatch, RootState } from '@/store/store';
import { fetchHierarchyTree } from '@/store/slices/hierarchySlice';
import { findPlant, findProject, findSite, plantsFor, sitesFor } from '@/lib/hierarchy';
import {
  APPROVED_HINT, APPROVE_ARM_MAX_MINUTES, ApproveErrors, ApproveFormValues, PendingDevice, approveBlocker, approveDefaults, boardBadge,
  buildApprovePayload, buildRejectPayload, derivedControllerId, relativeTime, scopeLocks, scopeText, shortTokenLabel, validateApproveForm,
} from '@/lib/pendingInbox';
import { shortHash } from '@/lib/boardProfiles';
import { approvePendingApi, rejectPendingApi } from '@/lib/provisioningApi';
import type { PendingInboxState } from '@/hooks/usePendingInbox';

const inputCls = 'w-full min-w-0 px-3 py-2 text-sm bg-card/80 border border-border/50 rounded-xl outline-none focus:border-brand-500/40 focus:ring-1 focus:ring-brand-500/20 disabled:opacity-70 disabled:cursor-not-allowed aria-[invalid=true]:border-red-500/60';
const selectCls = `${inputCls} cursor-pointer text-foreground dark:[color-scheme:dark]`;
const ARM_CHOICES = [60, 240, 720, 1440];
const armLabel = (m: number) => (m < 60 ? `${m} minutes` : m === 1440 ? '24 hours' : `${m / 60} hours`);

/** Wall-clock "now" for relative times, ticking every 15 s. */
function useNow(stepMs = 15_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), stepMs);
    return () => clearInterval(id);
  }, [stepMs]);
  return now;
}

function BoardCell({ p }: { p: PendingDevice }) {
  const b = boardBadge(p.board);
  return (
    <span className={`inline-flex items-center gap-1.5 ${b.ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-700 dark:text-red-400'}`} title={`${b.detail} Pinout ${shortHash(p.board.pinoutHash)}`}>
      {b.ok ? <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" /> : <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />}
      <span className="font-mono text-xs text-foreground">{b.label}</span>
      <span className="sr-only">{b.ok ? 'Pinout verified' : `Pinout problem: ${b.detail}`}</span>
    </span>
  );
}

interface Props {
  inbox: PendingInboxState;
  /** Called after an approval or rejection (e.g. to refresh the controller list). */
  onChanged?: () => void;
}

export function PendingDevicesInbox({ inbox, onChanged }: Props) {
  const now = useNow();
  const [approveTarget, setApproveTarget] = useState<PendingDevice | null>(null);
  const [rejectTarget, setRejectTarget] = useState<PendingDevice | null>(null);
  const { items, loading, loaded, error, live, refresh } = inbox;

  return (
    <section aria-label="Pending devices" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="flex items-center gap-2 text-base font-semibold"><PlugZap className="w-4 h-4 text-brand-600 dark:text-brand-400" aria-hidden="true" /> Pending devices</h2>
          <p className="text-xs text-muted-foreground mt-0.5 max-w-2xl">
            Controllers flashed with a zero-touch batch <code className="font-mono">config.h</code> that are not registered yet. They retry every minute; approve one to register and arm it — it then connects by itself.
          </p>
        </div>
        <div className="flex items-center gap-3 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5" title={live ? 'New devices appear immediately' : 'Refreshing every 30 s'}>
            <Radio className={`w-3.5 h-3.5 ${live ? 'text-emerald-700 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-400'}`} aria-hidden="true" />
            {live ? 'Live' : 'Polling'}
          </span>
          <button type="button" onClick={refresh} disabled={loading} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-border/50 bg-card/80 hover:border-brand-500/40 disabled:opacity-50">
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" /> Refresh
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" className="flex items-center justify-between gap-3 px-4 py-3 rounded-xl border border-red-500/25 bg-red-500/5 text-sm text-red-700 dark:text-red-400">
          <span className="flex items-center gap-2"><AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" /> {error}{loaded ? ' Showing the last loaded list.' : ''}</span>
          <button type="button" onClick={refresh} className="text-xs font-semibold underline underline-offset-2">Retry</button>
        </div>
      )}

      {!loaded && !error ? (
        <div className="h-32 rounded-2xl border border-border/30 bg-card/50 animate-pulse" aria-label="Loading pending devices" />
      ) : items.length === 0 && loaded ? (
        <div className="flex flex-col items-center justify-center text-center py-14 px-6 rounded-2xl border border-dashed border-border/50">
          <Inbox className="w-9 h-9 text-muted-foreground/40 mb-3" aria-hidden="true" />
          <h3 className="text-sm font-semibold mb-1">No devices waiting for approval</h3>
          <p className="text-xs text-muted-foreground max-w-md">
            Flash a controller with a zero-touch <code className="font-mono">config.h</code> (batch token from{' '}
            <Link href="/scada/provisioning" className="underline underline-offset-2">SCADA › Provisioning</Link>) and power it on. It appears here within about a minute.
          </p>
        </div>
      ) : items.length > 0 && (
        <div className="overflow-x-auto rounded-2xl border border-border/50 bg-card/60">
          <table className="w-full text-sm">
            <caption className="sr-only">Controllers waiting for approval</caption>
            <thead>
              <tr className="text-left text-[11px] uppercase tracking-wider text-muted-foreground border-b border-border/50">
                <th scope="col" className="px-3 py-2 font-semibold">IMEI</th>
                <th scope="col" className="px-3 py-2 font-semibold">MAC</th>
                <th scope="col" className="px-3 py-2 font-semibold">ICCID</th>
                <th scope="col" className="px-3 py-2 font-semibold">Board revision</th>
                <th scope="col" className="px-3 py-2 font-semibold">Firmware</th>
                <th scope="col" className="px-3 py-2 font-semibold">Last seen</th>
                <th scope="col" className="px-3 py-2 font-semibold">Batch / scope</th>
                <th scope="col" className="px-3 py-2 font-semibold text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {items.map((p) => {
                const blocker = approveBlocker(p);
                return (
                  <tr key={p.id} className="border-b border-border/30 last:border-0 align-top">
                    <td className="px-3 py-2.5 font-mono text-xs whitespace-nowrap">{p.imei}</td>
                    <td className="px-3 py-2.5 font-mono text-xs whitespace-nowrap">
                      {p.macAddress ?? '—'}
                      {p.macAlreadyRegistered && <span className="block text-[11px] font-sans text-red-700 dark:text-red-400">Already registered</span>}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-xs whitespace-nowrap">{p.simIccid ?? '—'}</td>
                    <td className="px-3 py-2.5 whitespace-nowrap"><BoardCell p={p} /></td>
                    <td className="px-3 py-2.5 font-mono text-xs whitespace-nowrap">{p.firmwareVersion ?? '—'}</td>
                    <td className="px-3 py-2.5 text-xs whitespace-nowrap" title={`${p.lastSeenAt ? new Date(p.lastSeenAt).toLocaleString() : ''} · ${p.attemptCount} attempt${p.attemptCount === 1 ? '' : 's'}`}>
                      {relativeTime(p.lastSeenAt, now)}
                    </td>
                    <td className="px-3 py-2.5 text-xs text-muted-foreground">
                      <span className="block truncate max-w-[14rem]" title={shortTokenLabel(p.token)}>{shortTokenLabel(p.token)}{p.token.state !== 'active' && <span className="text-red-700 dark:text-red-400"> ({p.token.state})</span>}</span>
                      <span className="block truncate max-w-[14rem]" title={scopeText(p.scope)}>{scopeText(p.scope)}</span>
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="flex justify-end gap-2">
                        <button type="button" onClick={() => setApproveTarget(p)} disabled={!!blocker} title={blocker ?? 'Register, arm and connect this controller'}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-gradient-to-r from-brand-500 to-cyan-500 text-white whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed">
                          <PlugZap className="w-3.5 h-3.5" aria-hidden="true" /> Approve &amp; Connect
                        </button>
                        <button type="button" onClick={() => setRejectTarget(p)} className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-border/60 hover:border-red-500/40 hover:text-red-700 dark:hover:text-red-400">
                          <XCircle className="w-3.5 h-3.5" aria-hidden="true" /> Reject
                        </button>
                      </div>
                      {blocker && <p className="mt-1 text-[11px] text-red-700 dark:text-red-400 text-right max-w-[16rem] ml-auto">{blocker}</p>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {approveTarget && (
        <ApprovePendingDialog
          device={approveTarget}
          onClose={() => setApproveTarget(null)}
          onApproved={() => { refresh(); onChanged?.(); }}
        />
      )}
      {rejectTarget && (
        <RejectPendingDialog
          device={rejectTarget}
          onClose={() => setRejectTarget(null)}
          onRejected={() => { setRejectTarget(null); refresh(); onChanged?.(); }}
        />
      )}
    </section>
  );
}

function DialogShell({ title, icon: Icon, busy, onClose, wide, children }: { title: string; icon: React.ElementType; busy: boolean; onClose: () => void; wide?: boolean; children: React.ReactNode }) {
  const titleId = useId();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-labelledby={titleId} className={`w-full ${wide ? 'max-w-xl' : 'max-w-md'} max-h-[92vh] overflow-y-auto rounded-2xl border border-border/50 bg-card/95 shadow-xl p-5 space-y-4`}>
        <div className="flex items-start justify-between gap-3">
          <h2 id={titleId} className="flex items-center gap-2 text-base font-semibold"><Icon className="w-4 h-4 text-brand-600 dark:text-brand-400" aria-hidden="true" /> {title}</h2>
          <button type="button" onClick={onClose} disabled={busy} aria-label="Close" className="p-1 rounded-lg hover:bg-muted/50 disabled:opacity-50"><X className="w-4 h-4" /></button>
        </div>
        {children}
      </div>
    </div>
  );
}

function Locked({ label, value, mono = true, extra }: { label: string; value: string | null; mono?: boolean; extra?: React.ReactNode }) {
  return (
    <div>
      <p className="block text-[11px] font-medium text-muted-foreground mb-0.5">{label}</p>
      <p className={`px-3 py-2 text-sm rounded-xl border border-dashed border-border/60 bg-muted/20 break-all ${mono ? 'font-mono text-xs' : ''}`}>
        {value ?? <span className="text-muted-foreground">Not reported — locked on first boot</span>}
        {extra}
      </p>
    </div>
  );
}

export function ApprovePendingDialog({ device, onClose, onApproved }: { device: PendingDevice; onClose: () => void; onApproved: () => void }) {
  const dispatch = useDispatch<AppDispatch>();
  const { tree, loaded: treeLoaded, error: treeError } = useSelector((s: RootState) => s.hierarchy);
  const [values, setValues] = useState<ApproveFormValues>(() => approveDefaults(device));
  const [errors, setErrors] = useState<ApproveErrors>({});
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [done, setDone] = useState<{ name: string; controllerId: string } | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const formId = useId();
  const locks = scopeLocks(device);
  const board = boardBadge(device.board);

  useEffect(() => { dispatch(fetchHierarchyTree()); }, [dispatch]);
  useEffect(() => { nameRef.current?.focus(); }, []);

  const plants = useMemo(() => plantsFor(tree, values.projectId), [tree, values.projectId]);
  const sites = useMemo(() => sitesFor(tree, values.projectId, values.plantId), [tree, values.projectId, values.plantId]);
  // Scope-fixed levels that are not in the caller's tree still show the token's names.
  const fixedProject = locks.project && !findProject(tree, values.projectId) ? device.scope.names.project ?? 'Batch project' : null;
  const fixedPlant = locks.plant && !findPlant(tree, values.plantId) ? device.scope.names.plant ?? 'Batch plant' : null;
  const fixedSite = locks.site && !findSite(tree, values.siteId) ? device.scope.names.site ?? 'Batch site' : null;

  const setField = <K extends keyof ApproveFormValues>(k: K, v: ApproveFormValues[K]) => {
    setValues((cur) => ({ ...cur, [k]: v }));
    if (errors[k]) setErrors((e) => ({ ...e, [k]: undefined }));
  };
  const changeLevel = (level: 'projectId' | 'plantId' | 'siteId', value: string) => {
    setValues((v) => {
      if (level === 'projectId') return { ...v, projectId: value, plantId: '', siteId: '' };
      if (level === 'plantId') return { ...v, plantId: value, siteId: '' };
      const st = findSite(tree, value);
      return st ? { ...v, siteId: st.id, plantId: st.plantId, projectId: st.projectId } : { ...v, siteId: '' };
    });
    setErrors((e) => ({ ...e, projectId: undefined, plantId: undefined, siteId: undefined }));
  };

  const approve = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitError(null);
    const found = validateApproveForm(values);
    setErrors(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    const r = await approvePendingApi(device.id, buildApprovePayload(values));
    setBusy(false);
    if (!r.ok) { setSubmitError(r.message); return; }
    setDone({ name: r.data.controller?.name ?? values.name.trim(), controllerId: r.data.controller?.controller?.assetId ?? (values.controllerId.trim().toUpperCase() || derivedControllerId(device.imei)) });
    onApproved();
  };

  if (done) {
    return (
      <DialogShell title="Approved & armed" icon={CheckCircle2} busy={false} onClose={onClose}>
        <div role="status" className="flex items-start gap-2 px-3 py-3 rounded-xl border border-emerald-500/25 bg-emerald-500/5 text-sm text-emerald-700 dark:text-emerald-400">
          <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>{APPROVED_HINT}</span>
        </div>
        <p className="text-xs text-muted-foreground">
          <span className="font-medium text-foreground">{done.name}</span> · Controller ID <span className="font-mono">{done.controllerId}</span> · IMEI <span className="font-mono">{device.imei}</span>.
          It appears in the Registry now and turns online after its next retry.
        </p>
        <div className="flex justify-end">
          <button type="button" onClick={onClose} className="px-4 py-2 text-sm font-semibold rounded-xl bg-gradient-to-r from-brand-500 to-cyan-500 text-white">Done</button>
        </div>
      </DialogShell>
    );
  }

  const fieldErr = (k: keyof ApproveFormValues) => errors[k] && <p id={`${formId}-${k}-err`} className="mt-1 text-xs text-red-700 dark:text-red-400">{errors[k]}</p>;
  const lockHint = (fixed: boolean) => fixed && <p className="mt-1 text-[11px] text-muted-foreground">Fixed by the batch token.</p>;

  return (
    <DialogShell title="Approve & Connect" icon={PlugZap} busy={busy} onClose={onClose} wide>
      <form onSubmit={approve} noValidate className="space-y-4">
        <fieldset className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <legend className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground mb-2">Reported by the device (locked)</legend>
          <Locked label="IMEI" value={device.imei} />
          <Locked label="ESP32 MAC" value={device.macAddress} />
          <Locked label="SIM ICCID" value={device.simIccid} />
          <Locked label="Board profile" value={board.label} extra={
            <span className={`ml-2 inline-flex items-center gap-1 font-sans text-[11px] ${board.ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-700 dark:text-red-400'}`}>
              {board.ok ? <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" /> : <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />}
              {board.ok ? `pinout ${shortHash(device.board.pinoutHash)} verified` : 'pinout not verified'}
            </span>
          } />
        </fieldset>

        <fieldset className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <legend className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground mb-2">Controller</legend>
          <div className="sm:col-span-2">
            <label htmlFor={`${formId}-name`} className="block text-xs font-medium text-muted-foreground mb-1">Controller name<span className="text-red-600 dark:text-red-400" aria-hidden="true"> *</span></label>
            <input id={`${formId}-name`} ref={nameRef} value={values.name} onChange={(e) => setField('name', e.target.value)} maxLength={80} placeholder="e.g. Pump House 1"
              className={inputCls} aria-invalid={!!errors.name} aria-describedby={errors.name ? `${formId}-name-err` : undefined} />
            {fieldErr('name')}
          </div>
          <div>
            <label htmlFor={`${formId}-projectId`} className="block text-xs font-medium text-muted-foreground mb-1">Project</label>
            <select id={`${formId}-projectId`} value={values.projectId} onChange={(e) => changeLevel('projectId', e.target.value)} disabled={locks.project || (!treeLoaded && !treeError)} className={selectCls} aria-invalid={!!errors.projectId}>
              <option value="">{treeLoaded || treeError ? 'No project' : 'Loading…'}</option>
              {fixedProject && <option value={values.projectId}>{fixedProject}</option>}
              {tree?.projects.map((p) => <option key={p.id} value={p.id} disabled={p.status === 'inactive'}>{p.name} ({p.code}){p.status === 'inactive' ? ' — inactive' : ''}</option>)}
            </select>
            {fieldErr('projectId') || lockHint(locks.project)}
          </div>
          <div>
            <label htmlFor={`${formId}-plantId`} className="block text-xs font-medium text-muted-foreground mb-1">Plant</label>
            <select id={`${formId}-plantId`} value={values.plantId} onChange={(e) => changeLevel('plantId', e.target.value)} disabled={locks.plant || !values.projectId || (!plants.length && !fixedPlant)} className={selectCls} aria-invalid={!!errors.plantId}>
              <option value="">{values.projectId ? (plants.length ? 'No plant' : 'No plants in this project') : 'Choose a project first'}</option>
              {fixedPlant && <option value={values.plantId}>{fixedPlant}</option>}
              {plants.map((p) => <option key={p.id} value={p.id} disabled={p.status === 'inactive'}>{p.name} ({p.code}){p.status === 'inactive' ? ' — inactive' : ''}</option>)}
            </select>
            {fieldErr('plantId') || lockHint(locks.plant)}
          </div>
          <div className="sm:col-span-2">
            <label htmlFor={`${formId}-siteId`} className="block text-xs font-medium text-muted-foreground mb-1">Site</label>
            <select id={`${formId}-siteId`} value={values.siteId} onChange={(e) => changeLevel('siteId', e.target.value)} disabled={locks.site || !values.projectId || (!sites.length && !fixedSite)} className={selectCls} aria-invalid={!!errors.siteId}>
              <option value="">{values.projectId ? (sites.length ? 'No site' : 'No sites here') : 'Choose a project first'}</option>
              {fixedSite && <option value={values.siteId}>{fixedSite}</option>}
              {sites.map((st) => <option key={st.id} value={st.id} disabled={st.status === 'inactive'}>{st.name} ({st.code}){st.status === 'inactive' ? ' — inactive' : ''}</option>)}
            </select>
            {fieldErr('siteId') || lockHint(locks.site)}
          </div>
          {treeError && <p className="sm:col-span-2 text-xs text-amber-700 dark:text-amber-400">Projects could not be loaded ({treeError.message}). You can still approve within the batch token&apos;s scope.</p>}
        </fieldset>

        <details className="rounded-xl border border-border/50 px-3 py-2 text-sm">
          <summary className="cursor-pointer text-xs font-medium text-muted-foreground">More options (Controller ID, APN, arming window)</summary>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-3">
            <div>
              <label htmlFor={`${formId}-controllerId`} className="block text-xs font-medium text-muted-foreground mb-1">Controller ID</label>
              <input id={`${formId}-controllerId`} value={values.controllerId} onChange={(e) => setField('controllerId', e.target.value)} placeholder={derivedControllerId(device.imei)}
                className={`${inputCls} font-mono`} aria-invalid={!!errors.controllerId} aria-describedby={errors.controllerId ? `${formId}-controllerId-err` : undefined} />
              {fieldErr('controllerId') || <p className="mt-1 text-[11px] text-muted-foreground">Optional; defaults to {derivedControllerId(device.imei)}.</p>}
            </div>
            <div>
              <label htmlFor={`${formId}-apn`} className="block text-xs font-medium text-muted-foreground mb-1">APN</label>
              <input id={`${formId}-apn`} value={values.apn} onChange={(e) => setField('apn', e.target.value)} placeholder="Optional"
                className={inputCls} aria-invalid={!!errors.apn} aria-describedby={errors.apn ? `${formId}-apn-err` : undefined} />
              {fieldErr('apn')}
            </div>
            <div>
              <label htmlFor={`${formId}-arm`} className="block text-xs font-medium text-muted-foreground mb-1">Arming window</label>
              <select id={`${formId}-arm`} value={values.armMinutes} onChange={(e) => setField('armMinutes', Number(e.target.value))} className={selectCls}>
                {ARM_CHOICES.filter((m) => m <= APPROVE_ARM_MAX_MINUTES).map((m) => <option key={m} value={m}>{armLabel(m)}</option>)}
              </select>
              {fieldErr('armMinutes')}
            </div>
          </div>
        </details>

        <p className="flex items-start gap-2 text-xs text-muted-foreground">
          <ShieldAlert className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden="true" />
          Approving registers this controller to you, bound to the IMEI, MAC, ICCID and board profile above, and arms it. Its next retry (about a minute) fetches its own MQTT credentials. The decision is audited.
        </p>
        {submitError && (
          <div role="alert" className="flex items-start gap-2 px-3 py-2 rounded-xl border border-red-500/25 bg-red-500/5 text-sm text-red-700 dark:text-red-400">
            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" /> {submitError}
          </div>
        )}
        <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="px-4 py-2 text-sm rounded-xl border border-border/50 disabled:opacity-50">Cancel</button>
          <button type="submit" disabled={busy || !board.ok} className="inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-semibold rounded-xl bg-gradient-to-r from-brand-500 to-cyan-500 text-white disabled:opacity-50 disabled:cursor-not-allowed">
            {busy ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <PlugZap className="w-4 h-4" aria-hidden="true" />} Approve &amp; Connect
          </button>
        </div>
      </form>
    </DialogShell>
  );
}

export function RejectPendingDialog({ device, onClose, onRejected }: { device: PendingDevice; onClose: () => void; onRejected: () => void }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reasonId = useId();
  const reject = async () => {
    setBusy(true); setError(null);
    const r = await rejectPendingApi(device.id, buildRejectPayload(reason));
    setBusy(false);
    if (!r.ok) { setError(r.message); return; }
    onRejected();
  };
  return (
    <DialogShell title="Reject pending device" icon={XCircle} busy={busy} onClose={onClose}>
      <p className="text-sm text-muted-foreground">
        IMEI <span className="font-mono text-foreground">{device.imei}</span> will not be registered and stops appearing here. It cannot connect; the entry is deleted automatically after 7 days. The decision is audited.
      </p>
      <label className="block" htmlFor={reasonId}>
        <span className="block text-[11px] text-muted-foreground mb-0.5">Reason (optional)</span>
      </label>
      <input id={reasonId} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} placeholder="e.g. Unknown device / wrong site" className={inputCls} />
      {error && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onClose} disabled={busy} className="px-4 py-2 text-sm rounded-xl border border-border/50 disabled:opacity-50">Cancel</button>
        <button type="button" onClick={reject} disabled={busy} className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-xl bg-red-600 text-white hover:bg-red-700 disabled:opacity-50">
          {busy && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />} Reject
        </button>
      </div>
    </DialogShell>
  );
}
