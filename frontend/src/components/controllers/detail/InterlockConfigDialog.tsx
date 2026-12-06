'use client';

/**
 * DO interlocks & permissives editor (Phase 2C) — engineer / admin / super_admin only (the page
 * opens it only for those roles; the backend enforces it again). Rules are edited locally and
 * saved together (PUT /api/controllers/:id/interlocks, audited with before/after).
 */
import { useEffect, useId, useMemo, useState } from 'react';
import { Loader2, Pencil, Plus, ShieldAlert, Trash2, X } from 'lucide-react';
import type { ControllerChannels } from '@/lib/controllerChannels';
import {
  AI_OPERATORS, INTERLOCK_ACTIONS, InterlockRule, MAX_INTERLOCKS, RuleErrors, RuleForm,
  describeRule, formToRule, newRuleForm, pickInterlocks, ruleToForm, validateRuleForm,
} from '@/lib/controllerInterlocks';
import { updateControllerInterlocksApi } from '@/lib/controllerRegistryApi';

interface Props {
  deviceId: string;
  controllerName: string;
  rules: InterlockRule[];
  channels: ControllerChannels | undefined;
  io: { di: number; do: number; ai: number };
  onSaved: () => void;
  onClose: () => void;
}

const inputCls = 'w-full min-w-0 px-2.5 py-1.5 text-sm bg-card/80 border border-border/50 rounded-lg outline-none focus:border-brand-500/40 focus:ring-1 focus:ring-brand-500/20 aria-[invalid=true]:border-red-500/60 dark:[color-scheme:dark]';

function Field({ label, error, children }: { label: string; error?: string; children: React.ReactNode }) {
  return (
    <label className="block min-w-0">
      <span className="block text-[11px] text-muted-foreground mb-0.5">{label}</span>
      {children}
      {error && <span className="block text-[11px] text-red-700 dark:text-red-400 mt-0.5">{error}</span>}
    </label>
  );
}

export function InterlockConfigDialog({ deviceId, controllerName, rules: initialRules, channels, io, onSaved, onClose }: Props) {
  const titleId = useId();
  // Local working copy as forms; saved together.
  const [forms, setForms] = useState<RuleForm[]>(() => initialRules.map(ruleToForm));
  const [editing, setEditing] = useState<{ index: number | null; form: RuleForm } | null>(null);
  const [errors, setErrors] = useState<RuleErrors>({});
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const dirty = JSON.stringify(forms) !== JSON.stringify(initialRules.map(ruleToForm));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) { if (editing) setEditing(null); else onClose(); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, editing, onClose]);

  const preview = useMemo(() => pickInterlocks(forms.map((f, i) => ({ ...formToRule(f), id: f.id || `new-${i}` }))), [forms]);
  const channelLabel = (prefix: 'DI' | 'DO' | 'AI', i: number) => {
    const tag = (prefix === 'DI' ? channels?.di[i]?.tag : prefix === 'DO' ? channels?.do[i]?.tag : channels?.ai[i]?.tag)?.trim();
    return `${prefix}${i + 1}${tag ? ` — ${tag}` : ''}`;
  };

  const setField = <K extends keyof RuleForm>(k: K, v: RuleForm[K]) => setEditing((e) => (e ? { ...e, form: { ...e.form, [k]: v } } : e));
  const applyEdit = () => {
    if (!editing) return;
    const found = validateRuleForm(editing.form, io);
    setErrors(found);
    if (Object.keys(found).length) return;
    setForms((list) => (editing.index === null ? [...list, editing.form] : list.map((f, i) => (i === editing.index ? editing.form : f))));
    setEditing(null);
  };

  const save = async () => {
    setBusy(true);
    setServerError(null);
    const r = await updateControllerInterlocksApi(deviceId, forms.map(formToRule));
    setBusy(false);
    if (!r.ok) { setServerError(r.message); return; }
    onSaved();
    onClose();
  };

  const f = editing?.form;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-labelledby={titleId} className="w-full max-w-3xl max-h-[92vh] overflow-y-auto rounded-2xl border border-border/50 bg-card/95 shadow-xl p-5 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 id={titleId} className="flex items-center gap-2 text-base font-semibold">
              <ShieldAlert className="w-4 h-4 text-brand-600 dark:text-brand-400" aria-hidden="true" /> Interlocks &amp; permissives
            </h2>
            <p className="text-xs text-muted-foreground mt-0.5 break-words">
              {controllerName} — checked by the server immediately before every output command. A rule whose input is unknown (no live data) blocks for safety. There is no override.
            </p>
          </div>
          <button type="button" onClick={onClose} disabled={busy} aria-label="Close" className="p-1 rounded-lg hover:bg-slate-500/10 disabled:opacity-50"><X className="w-4 h-4" aria-hidden="true" /></button>
        </div>

        {forms.length === 0 ? (
          <p className="text-sm text-muted-foreground py-4 text-center rounded-xl border border-dashed border-border/50">No rules. Outputs can be switched whenever the other command checks pass.</p>
        ) : (
          <ul className="space-y-2">
            {forms.map((rf, i) => (
              <li key={rf.id || `new-${i}`} className={`flex flex-wrap items-start justify-between gap-3 rounded-xl border p-3 ${rf.enabled ? 'border-border/50' : 'border-dashed border-border/40 opacity-70'}`}>
                <div className="min-w-0">
                  <p className="text-sm font-medium break-words">{preview[i] ? describeRule(preview[i], channels) : '—'}</p>
                  <p className="text-xs text-muted-foreground break-words">{rf.reason}</p>
                  {!rf.enabled && <p className="text-[11px] font-semibold uppercase text-muted-foreground mt-0.5">Disabled</p>}
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <label className="inline-flex items-center gap-1.5 text-xs">
                    <input type="checkbox" checked={rf.enabled} onChange={(e) => setForms((list) => list.map((x, j) => (j === i ? { ...x, enabled: e.target.checked } : x)))} />
                    Enabled
                  </label>
                  <button type="button" onClick={() => { setErrors({}); setEditing({ index: i, form: rf }); }} className="p-1.5 rounded-lg border border-border/50 hover:bg-muted/40" aria-label={`Edit rule ${i + 1}`}><Pencil className="w-3.5 h-3.5" aria-hidden="true" /></button>
                  <button type="button" onClick={() => setForms((list) => list.filter((_, j) => j !== i))} className="p-1.5 rounded-lg border border-red-500/30 text-red-700 dark:text-red-400 hover:bg-red-500/10" aria-label={`Delete rule ${i + 1}`}><Trash2 className="w-3.5 h-3.5" aria-hidden="true" /></button>
                </div>
              </li>
            ))}
          </ul>
        )}

        {!editing && forms.length < MAX_INTERLOCKS && (
          <button type="button" onClick={() => { setErrors({}); setEditing({ index: null, form: newRuleForm() }); }} className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-xl border border-border/50 hover:bg-muted/40">
            <Plus className="w-4 h-4" aria-hidden="true" /> Add rule
          </button>
        )}

        {editing && f && (
          <section aria-label={editing.index === null ? 'New rule' : 'Edit rule'} className="rounded-xl border border-brand-500/30 p-3 space-y-3">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <Field label="Rule type">
                <select className={inputCls} value={f.type} onChange={(e) => setField('type', e.target.value as RuleForm['type'])}>
                  <option value="INTERLOCK">Interlock (block while…)</option>
                  <option value="PERMISSIVE">Permissive (allow only while…)</option>
                </select>
              </Field>
              <Field label="Output" error={errors.target}>
                <select className={inputCls} value={f.target} onChange={(e) => setField('target', e.target.value)}>
                  {Array.from({ length: io.do }, (_, i) => <option key={i} value={`DO${i + 1}`}>{channelLabel('DO', i)}</option>)}
                </select>
              </Field>
              <Field label="Applies to">
                <select className={inputCls} value={f.action} onChange={(e) => setField('action', e.target.value as RuleForm['action'])}>
                  {INTERLOCK_ACTIONS.map((a) => <option key={a} value={a}>{a === 'BOTH' ? 'ON and OFF' : `Turning ${a}`}</option>)}
                </select>
              </Field>
              <Field label="Condition source">
                <select className={inputCls} value={f.source} onChange={(e) => {
                  const source = e.target.value as RuleForm['source'];
                  setEditing((ed) => (ed ? { ...ed, form: { ...ed.form, source, channel: source === 'DI' ? 'DI1' : source === 'AI' ? 'AI1' : '' } } : ed));
                }}>
                  <option value="AI">Analog input value</option>
                  <option value="DI">Digital input state</option>
                  <option value="CRITICAL_ALARM">Active CRITICAL alarm</option>
                </select>
              </Field>
            </div>
            {f.source !== 'CRITICAL_ALARM' && (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                <Field label="Input" error={errors.channel}>
                  <select className={inputCls} value={f.channel} onChange={(e) => setField('channel', e.target.value)}>
                    {Array.from({ length: f.source === 'DI' ? io.di : io.ai }, (_, i) => (
                      <option key={i} value={`${f.source}${i + 1}`}>{channelLabel(f.source as 'DI' | 'AI', i)}</option>
                    ))}
                  </select>
                </Field>
                {f.source === 'DI' ? (
                  <Field label="State">
                    <select className={inputCls} value={f.state} onChange={(e) => setField('state', e.target.value as 'HIGH' | 'LOW')}>
                      <option value="HIGH">HIGH</option><option value="LOW">LOW</option>
                    </select>
                  </Field>
                ) : (
                  <>
                    <Field label="Comparison">
                      <select className={inputCls} value={f.operator} onChange={(e) => setField('operator', e.target.value as RuleForm['operator'])}>
                        {AI_OPERATORS.map((o) => <option key={o} value={o}>{o}</option>)}
                      </select>
                    </Field>
                    <Field label="Value (engineering units)" error={errors.value}>
                      <input className={inputCls} inputMode="decimal" value={f.value} onChange={(e) => setField('value', e.target.value)} aria-invalid={!!errors.value} />
                    </Field>
                  </>
                )}
              </div>
            )}
            <Field label="Reason shown to operators" error={errors.reason}>
              <input className={inputCls} value={f.reason} placeholder="e.g. Dry-run protection: tank level below 15%" onChange={(e) => setField('reason', e.target.value)} aria-invalid={!!errors.reason} />
            </Field>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setEditing(null)} className="px-3 py-1.5 text-sm rounded-xl border border-border/50">Cancel</button>
              <button type="button" onClick={applyEdit} className="px-3 py-1.5 text-sm font-semibold rounded-xl border border-brand-500/40 text-brand-700 dark:text-brand-300">{editing.index === null ? 'Add to list' : 'Update rule'}</button>
            </div>
          </section>
        )}

        {serverError && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{serverError}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="px-4 py-2 text-sm font-medium rounded-xl border border-border/50 disabled:opacity-50">Cancel</button>
          <button type="button" onClick={save} disabled={busy || !!editing || !dirty} className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-xl bg-gradient-to-r from-brand-500 to-cyan-500 text-white disabled:opacity-50">
            {busy && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />} Save rules
          </button>
        </div>
      </div>
    </div>
  );
}
