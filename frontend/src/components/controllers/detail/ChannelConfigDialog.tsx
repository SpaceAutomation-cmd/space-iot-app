'use client';

/**
 * Channel configuration (control roles): tags, DI state text, the DI that confirms each DO's
 * equipment, AI unit + linear scaling, and (Phase 2A) alarm rules: AI LL/L/H/HH limits with a
 * deadband in engineering units, and DI alarm state / severity / message. Alarm rules are editable
 * by engineers and administrators only (shown read-only to other control roles, and sent back
 * unchanged). It never changes what the controller reports or how commands are confirmed. The
 * backend re-validates everything and enforces the roles.
 */
import { useEffect, useId, useMemo, useState } from 'react';
import { BellRing, Loader2, SlidersHorizontal, X } from 'lucide-react';
import {
  AI_LIMIT_KEYS, AI_LIMIT_LABELS, ChannelCounts, ChannelForm, ControllerChannels, DI_ALARM_SEVERITIES, DiAlarmState,
  buildChannelPayload, channelsToForm, validateChannelForm,
} from '@/lib/controllerChannels';
import { updateControllerChannelsApi } from '@/lib/controllerRegistryApi';

interface Props {
  deviceId: string;
  controllerName: string;
  channels: ControllerChannels | undefined;
  counts: ChannelCounts;
  /** Engineer / admin / super_admin: alarm rules are editable (backend ALARM_CONFIG_ROLES). */
  canConfigureAlarms: boolean;
  onSaved: () => void;
  onClose: () => void;
}

const inputCls = 'w-full min-w-0 px-2.5 py-1.5 text-sm bg-card/80 border border-border/50 rounded-lg outline-none focus:border-brand-500/40 focus:ring-1 focus:ring-brand-500/20 aria-[invalid=true]:border-red-500/60';

/** Unit the alarm limits are entered in: the configured unit when all four scaling values are set. */
function engUnit(c: ChannelForm['ai'][number]): string {
  const scaled = [c.inMin, c.inMax, c.outMin, c.outMax].every((v) => v.trim() !== '' && Number.isFinite(Number(v)));
  return scaled ? (c.unit.trim() || 'engineering units') : 'volts (no scaling)';
}

function Field({ label, error, children }: { label: string; error?: string; children: React.ReactNode }) {
  return (
    <label className="block min-w-0">
      <span className="block text-[11px] text-muted-foreground mb-0.5">{label}</span>
      {children}
      {error && <span className="block text-[11px] text-red-700 dark:text-red-400 mt-0.5">{error}</span>}
    </label>
  );
}

export function ChannelConfigDialog({ deviceId, controllerName, channels, counts, canConfigureAlarms, onSaved, onClose }: Props) {
  const titleId = useId();
  const [form, setForm] = useState<ChannelForm>(() => channelsToForm(channels, counts));
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const errors = useMemo(() => validateChannelForm(form, counts), [form, counts]);
  const shown = submitted ? errors : {};

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const set = <K extends keyof ChannelForm>(kind: K, i: number, field: keyof ChannelForm[K][number], value: string | boolean) =>
    setForm((f) => ({ ...f, [kind]: f[kind].map((row, j) => (j === i ? { ...row, [field]: value } : row)) }));

  const save = async () => {
    setSubmitted(true);
    setServerError(null);
    if (Object.keys(errors).length) return;
    setBusy(true);
    const r = await updateControllerChannelsApi(deviceId, buildChannelPayload(form));
    setBusy(false);
    if (!r.ok) { setServerError(r.message); return; }
    onSaved();
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-labelledby={titleId} className="w-full max-w-3xl max-h-[92vh] overflow-y-auto rounded-2xl border border-border/50 bg-card/95 shadow-xl p-5 space-y-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 id={titleId} className="flex items-center gap-2 text-base font-semibold">
              <SlidersHorizontal className="w-4 h-4 text-brand-600 dark:text-brand-400" aria-hidden="true" /> Channel configuration
            </h2>
            <p className="text-xs text-muted-foreground mt-0.5 break-words">{controllerName} — names, units and scaling shown on the dashboard, and alarm rules. Leave a field empty to use the default.</p>
            {!canConfigureAlarms && (
              <p className="text-[11px] text-amber-700 dark:text-amber-400 mt-1">Alarm rules are shown read-only: only engineers and administrators can change them.</p>
            )}
          </div>
          <button type="button" onClick={onClose} disabled={busy} aria-label="Close" className="p-1 rounded-lg hover:bg-slate-500/10 disabled:opacity-50">
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {counts.di + counts.do + counts.ai === 0 && (
          <p className="text-sm text-muted-foreground">This controller has no DI, DO or AI channels to configure.</p>
        )}

        {counts.di > 0 && (
        <section aria-label="Digital inputs" className="space-y-2">
          <h3 className="text-sm font-semibold">Digital inputs</h3>
          {form.di.map((c, i) => (
            <div key={i} className="grid grid-cols-[3rem_1fr] sm:grid-cols-[3rem_2fr_1fr_1fr] gap-2 items-end">
              <span className="text-xs font-semibold text-muted-foreground pb-2">DI{i + 1}</span>
              <Field label="Tag" error={shown[`di.${i}.tag`]}><input className={inputCls} value={c.tag} placeholder="e.g. Pump Run" onChange={(e) => set('di', i, 'tag', e.target.value)} aria-invalid={!!shown[`di.${i}.tag`]} /></Field>
              <Field label="HIGH text" error={shown[`di.${i}.onText`]}><input className={inputCls} value={c.onText} placeholder="HIGH" onChange={(e) => set('di', i, 'onText', e.target.value)} aria-invalid={!!shown[`di.${i}.onText`]} /></Field>
              <Field label="LOW text" error={shown[`di.${i}.offText`]}><input className={inputCls} value={c.offText} placeholder="LOW" onChange={(e) => set('di', i, 'offText', e.target.value)} aria-invalid={!!shown[`di.${i}.offText`]} /></Field>
              <div className="col-span-2 sm:col-span-3 sm:col-start-2 grid grid-cols-2 sm:grid-cols-[1fr_1fr_2fr] gap-2">
                <Field label="Alarm on" error={shown[`di.${i}.alarmOnState`]}>
                  <select className={inputCls} value={c.alarmOnState} disabled={!canConfigureAlarms} onChange={(e) => set('di', i, 'alarmOnState', e.target.value as DiAlarmState)}>
                    <option value="NONE">No alarm</option>
                    <option value="HIGH">HIGH ({c.onText.trim() || 'HIGH'})</option>
                    <option value="LOW">LOW ({c.offText.trim() || 'LOW'})</option>
                  </select>
                </Field>
                <Field label="Severity" error={shown[`di.${i}.alarmSeverity`]}>
                  <select className={inputCls} value={c.alarmSeverity} disabled={!canConfigureAlarms || c.alarmOnState === 'NONE'} onChange={(e) => set('di', i, 'alarmSeverity', e.target.value)}>
                    <option value="">Default (HIGH)</option>
                    {DI_ALARM_SEVERITIES.map((sv) => <option key={sv} value={sv}>{sv}</option>)}
                  </select>
                </Field>
                <Field label="Alarm message" error={shown[`di.${i}.alarmMessage`]}>
                  <input className={inputCls} value={c.alarmMessage} placeholder="e.g. Pump tripped on overload" disabled={!canConfigureAlarms || c.alarmOnState === 'NONE'} onChange={(e) => set('di', i, 'alarmMessage', e.target.value)} aria-invalid={!!shown[`di.${i}.alarmMessage`]} />
                </Field>
              </div>
            </div>
          ))}
        </section>
        )}

        {counts.do > 0 && (
        <section aria-label="Digital outputs" className="space-y-2">
          <h3 className="text-sm font-semibold">Digital outputs</h3>
          {counts.di > 0 && <p className="text-[11px] text-muted-foreground">The feedback input is the DI wired to the equipment&apos;s run/open contact. Equipment is shown as running only when that DI is HIGH.</p>}
          {form.do.map((c, i) => (
            <div key={i} className={counts.di > 0 ? 'grid grid-cols-[3rem_1fr] sm:grid-cols-[3rem_2fr_1fr] gap-2 items-end' : 'grid grid-cols-[3rem_1fr] gap-2 items-end'}>
              <span className="text-xs font-semibold text-muted-foreground pb-2">DO{i + 1}</span>
              <Field label="Tag" error={shown[`do.${i}.tag`]}><input className={inputCls} value={c.tag} placeholder="e.g. Pump Start" onChange={(e) => set('do', i, 'tag', e.target.value)} aria-invalid={!!shown[`do.${i}.tag`]} /></Field>
              {counts.di > 0 ? (
              <Field label="Feedback input" error={shown[`do.${i}.feedbackDi`]}>
                <select className={inputCls} value={c.feedbackDi} onChange={(e) => set('do', i, 'feedbackDi', e.target.value)}>
                  <option value="">None</option>
                  {Array.from({ length: counts.di }, (_, k) => <option key={k} value={String(k + 1)}>DI{k + 1}{form.di[k]?.tag.trim() ? ` — ${form.di[k].tag.trim()}` : ''}</option>)}
                </select>
              </Field>
              ) : null}
            </div>
          ))}
        </section>
        )}

        {counts.ai > 0 && (
        <section aria-label="Analog inputs" className="space-y-3">
          <h3 className="text-sm font-semibold">Analog inputs</h3>
          <p className="text-[11px] text-muted-foreground">Scaling maps the terminal voltage linearly: input min → output min, input max → output max (e.g. 0.5–3.0 V → 0–10 bar). Leave all four empty to show volts.</p>
          <p className="text-[11px] text-muted-foreground">Alarm limits apply to the scaled value (volts when unscaled) and must increase LL &lt; L &lt; H &lt; HH; leave a limit empty to skip it. An alarm clears only when the value returns past its limit by more than the deadband. HH/LL raise CRITICAL alarms, H/L MEDIUM.</p>
          {form.ai.map((c, i) => (
            <div key={i} className="rounded-xl border border-border/40 p-3 space-y-2">
              <div className="grid grid-cols-[3rem_1fr] sm:grid-cols-[3rem_2fr_1fr_1fr] gap-2 items-end">
                <span className="text-xs font-semibold text-muted-foreground pb-2">AI{i + 1}</span>
                <Field label="Tag" error={shown[`ai.${i}.tag`]}><input className={inputCls} value={c.tag} placeholder="e.g. Line Pressure" onChange={(e) => set('ai', i, 'tag', e.target.value)} aria-invalid={!!shown[`ai.${i}.tag`]} /></Field>
                <Field label="Unit" error={shown[`ai.${i}.unit`]}><input className={inputCls} value={c.unit} placeholder="bar" onChange={(e) => set('ai', i, 'unit', e.target.value)} aria-invalid={!!shown[`ai.${i}.unit`]} /></Field>
                <Field label="Decimals" error={shown[`ai.${i}.decimals`]}><input className={inputCls} inputMode="numeric" value={c.decimals} placeholder="2" onChange={(e) => set('ai', i, 'decimals', e.target.value)} aria-invalid={!!shown[`ai.${i}.decimals`]} /></Field>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 sm:pl-14">
                <Field label="Input min (V)" error={shown[`ai.${i}.inMin`]}><input className={inputCls} inputMode="decimal" value={c.inMin} onChange={(e) => set('ai', i, 'inMin', e.target.value)} aria-invalid={!!shown[`ai.${i}.inMin`]} /></Field>
                <Field label="Input max (V)" error={shown[`ai.${i}.inMax`]}><input className={inputCls} inputMode="decimal" value={c.inMax} onChange={(e) => set('ai', i, 'inMax', e.target.value)} aria-invalid={!!shown[`ai.${i}.inMax`]} /></Field>
                <Field label="Output min" error={shown[`ai.${i}.outMin`]}><input className={inputCls} inputMode="decimal" value={c.outMin} onChange={(e) => set('ai', i, 'outMin', e.target.value)} aria-invalid={!!shown[`ai.${i}.outMin`]} /></Field>
                <Field label="Output max" error={shown[`ai.${i}.outMax`]}><input className={inputCls} inputMode="decimal" value={c.outMax} onChange={(e) => set('ai', i, 'outMax', e.target.value)} aria-invalid={!!shown[`ai.${i}.outMax`]} /></Field>
              </div>
              {shown[`ai.${i}.scaling`] && <p className="text-[11px] text-red-700 dark:text-red-400 sm:pl-14">{shown[`ai.${i}.scaling`]}</p>}
              <fieldset className="sm:pl-14 space-y-2" disabled={!canConfigureAlarms}>
                <legend className="sr-only">AI{i + 1} alarm limits</legend>
                <label className="inline-flex items-center gap-2 text-xs font-medium">
                  <input type="checkbox" checked={c.alarmsEnabled} onChange={(e) => set('ai', i, 'alarmsEnabled', e.target.checked)} />
                  <BellRing className="w-3.5 h-3.5 text-brand-600 dark:text-brand-400" aria-hidden="true" />
                  Alarms {c.alarmsEnabled ? 'on' : 'off'} — limits in {engUnit(c)}
                </label>
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                  {AI_LIMIT_KEYS.map((k) => (
                    <Field key={k} label={`${AI_LIMIT_LABELS[k].short} — ${AI_LIMIT_LABELS[k].long}`} error={shown[`ai.${i}.${k}`]}>
                      <input className={inputCls} inputMode="decimal" value={c[k]} onChange={(e) => set('ai', i, k, e.target.value)} aria-invalid={!!shown[`ai.${i}.${k}`]} />
                    </Field>
                  ))}
                  <Field label="Deadband" error={shown[`ai.${i}.deadband`]}>
                    <input className={inputCls} inputMode="decimal" value={c.deadband} placeholder="0" onChange={(e) => set('ai', i, 'deadband', e.target.value)} aria-invalid={!!shown[`ai.${i}.deadband`]} />
                  </Field>
                </div>
                {shown[`ai.${i}.limits`] && <p className="text-[11px] text-red-700 dark:text-red-400">{shown[`ai.${i}.limits`]}</p>}
              </fieldset>
            </div>
          ))}
        </section>
        )}

        {serverError && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{serverError}</p>}

        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="px-4 py-2 text-sm font-medium rounded-xl border border-border/50 disabled:opacity-50">Cancel</button>
          <button type="button" onClick={save} disabled={busy} className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-xl bg-gradient-to-r from-brand-500 to-cyan-500 text-white disabled:opacity-50">
            {busy && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />} Save
          </button>
        </div>
      </div>
    </div>
  );
}
