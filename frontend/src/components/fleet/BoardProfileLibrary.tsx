'use client';

/**
 * SCADA › Provisioning › Board Pinout Library. Versioned ESP32 board profiles: everyone sees them;
 * engineers / admins create, edit (pins only while unused), clone a new hardware revision,
 * archive and delete. Pin problems (flash GPIO 6–11, input-only 34–39 as outputs, duplicates,
 * non-DAC AO …) are highlighted live; the server validates again and computes the pinoutHash.
 */
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { AlertTriangle, Archive, CircuitBoard, Copy, FileCode2, Loader2, Pencil, Plus, RefreshCw, RotateCcw, Star, Trash2, X } from 'lucide-react';
import {
  BoardPins, BoardProfileView, HW_REVISION_PATTERN, PROFILE_CODE_PATTERN, PinIssue, TEMPLATE_PINS, issuesByField, pickProfile, shortHash, validatePins,
} from '@/lib/boardProfiles';
import { cloneBoardProfileApi, createBoardProfileApi, deleteBoardProfileApi, listBoardProfilesApi, updateBoardProfileApi } from '@/lib/provisioningApi';
import { ConfigHCard } from './ConfigHCard';

const inputCls = 'w-full min-w-0 px-2 py-1.5 text-sm bg-card/80 border border-border/50 rounded-lg outline-none focus:border-brand-500/40 aria-[invalid=true]:border-red-500/70 aria-[invalid=true]:bg-red-500/5 disabled:opacity-60 dark:[color-scheme:dark]';
const btn = 'inline-flex items-center gap-1 px-2 py-1 text-xs rounded-lg border border-border/50 hover:bg-muted/40 disabled:opacity-50';

type Editor = { mode: 'create' } | { mode: 'edit'; profile: BoardProfileView } | { mode: 'clone'; profile: BoardProfileView };
const clonePins = (p: BoardPins): BoardPins => JSON.parse(JSON.stringify(p));

function GpioInput({ value, onChange, issues, disabled, label }: { value: number | null | undefined; onChange: (v: number | null) => void; issues?: PinIssue[]; disabled?: boolean; label: string }) {
  const [text, setText] = useState(value === null || value === undefined ? '' : String(value));
  useEffect(() => { setText(value === null || value === undefined ? '' : String(value)); }, [value]);
  return (
    <span className="block min-w-0">
      <input
        aria-label={label} className={`${inputCls} font-mono tabular-nums`} inputMode="numeric" value={text} disabled={disabled}
        aria-invalid={!!issues?.length} title={issues?.map((i) => i.message).join('\n')}
        // Non-numbers stay NaN so the live validation flags them (GPIO_INVALID).
        onChange={(e) => { setText(e.target.value); onChange(e.target.value.trim() === '' ? null : Number(e.target.value)); }}
      />
    </span>
  );
}

function PinEditor({ pins, setPins, readOnly }: { pins: BoardPins; setPins: (p: BoardPins) => void; readOnly: boolean }) {
  const v = useMemo(() => validatePins(pins), [pins]);
  const byField = useMemo(() => issuesByField([...v.errors]), [v]);
  const set = (fn: (p: BoardPins) => void) => { const next = clonePins(pins); fn(next); setPins(next); };
  const row = 'grid grid-cols-[3.2rem_5rem_1fr] items-center gap-2';
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <fieldset className="rounded-xl border border-border/40 p-3 space-y-1.5" disabled={readOnly}>
          <legend className="px-1 text-xs font-semibold">Digital inputs</legend>
          {pins.di.map((p, i) => (
            <div key={p.channel} className={row}>
              <span className="text-xs font-semibold text-muted-foreground">{p.channel}</span>
              <GpioInput label={`${p.channel} GPIO`} value={p.gpio} issues={[...(byField[`di.${i}.gpio`] ?? [])]} disabled={readOnly} onChange={(g) => set((x) => { x.di[i].gpio = g as number; })} />
              <span className="flex flex-wrap items-center gap-2 text-[11px]">
                <select aria-label={`${p.channel} pull`} className={`${inputCls} !w-auto !py-1 text-xs`} value={p.pullup ? 'up' : p.pulldown ? 'down' : 'none'} aria-invalid={!!byField[`di.${i}.gpio`]?.some((x) => x.code === 'NO_INTERNAL_PULL')}
                  onChange={(e) => set((x) => { x.di[i].pullup = e.target.value === 'up' || undefined; x.di[i].pulldown = e.target.value === 'down' || undefined; })}>
                  <option value="none">no pull</option><option value="up">pull-up</option><option value="down">pull-down</option>
                </select>
                <label className="inline-flex items-center gap-1"><input type="checkbox" checked={!!p.activeLow} onChange={(e) => set((x) => { x.di[i].activeLow = e.target.checked || undefined; })} />active LOW</label>
              </span>
            </div>
          ))}
        </fieldset>
        <fieldset className="rounded-xl border border-border/40 p-3 space-y-1.5" disabled={readOnly}>
          <legend className="px-1 text-xs font-semibold">Digital outputs</legend>
          {pins.do.map((p, i) => (
            <div key={p.channel} className={row}>
              <span className="text-xs font-semibold text-muted-foreground">{p.channel}</span>
              <GpioInput label={`${p.channel} GPIO`} value={p.gpio} issues={byField[`do.${i}.gpio`]} disabled={readOnly} onChange={(g) => set((x) => { x.do[i].gpio = g as number; })} />
              <label className="inline-flex items-center gap-1 text-[11px]"><input type="checkbox" checked={!!p.activeLow} onChange={(e) => set((x) => { x.do[i].activeLow = e.target.checked || undefined; })} />active LOW</label>
            </div>
          ))}
        </fieldset>
        <fieldset className="rounded-xl border border-border/40 p-3 space-y-1.5" disabled={readOnly}>
          <legend className="px-1 text-xs font-semibold">Analog inputs / outputs</legend>
          {pins.ai.map((p, i) => (
            <div key={p.channel} className={row}>
              <span className="text-xs font-semibold text-muted-foreground">{p.channel}</span>
              <GpioInput label={`${p.channel} GPIO`} value={p.gpio} issues={byField[`ai.${i}.gpio`]} disabled={readOnly} onChange={(g) => set((x) => { x.ai[i].gpio = g as number; })} />
              <span className="text-[11px]">ADC</span>
            </div>
          ))}
          {pins.ao.map((p, i) => (
            <div key={p.channel} className={row}>
              <span className="text-xs font-semibold text-muted-foreground">{p.channel}</span>
              <GpioInput label={`${p.channel} GPIO`} value={p.gpio} issues={byField[`ao.${i}.gpio`]} disabled={readOnly} onChange={(g) => set((x) => { x.ao[i].gpio = g as number; })} />
              <span className="text-[11px]">DAC (25 / 26)</span>
            </div>
          ))}
        </fieldset>
        <fieldset className="rounded-xl border border-border/40 p-3 space-y-1.5" disabled={readOnly}>
          <legend className="px-1 text-xs font-semibold">EC200U-CN modem</legend>
          {([['rxGpio', 'RX (← modem TX)'], ['txGpio', 'TX (→ modem RX)'], ['pwrKeyGpio', 'PWRKEY (optional)'], ['statusGpio', 'STATUS (optional)']] as const).map(([k, label]) => (
            <div key={k} className={row}>
              <span className="text-[11px] font-semibold text-muted-foreground col-span-1">{k.replace('Gpio', '').toUpperCase()}</span>
              <GpioInput label={label} value={pins.modem[k]} issues={byField[`modem.${k}`]} disabled={readOnly} onChange={(g) => set((x) => { (x.modem as any)[k] = g; })} />
              <span className="text-[11px]">{label}</span>
            </div>
          ))}
        </fieldset>
      </div>
      {v.errors.length > 0 && (
        <ul role="alert" className="rounded-xl border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs text-red-800 dark:text-red-300 space-y-0.5">
          {v.errors.map((e, i) => <li key={i}><span className="font-mono">{e.path}</span>: {e.message}</li>)}
        </ul>
      )}
      {v.warnings.length > 0 && (
        <ul className="rounded-xl border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-800 dark:text-amber-300 space-y-0.5">
          {v.warnings.map((e, i) => <li key={i}><span className="font-mono">{e.path}</span>: {e.message}</li>)}
        </ul>
      )}
    </div>
  );
}

function ProfileEditor({ editor, onClose, onSaved }: { editor: Editor; onClose: () => void; onSaved: (msg: string) => void }) {
  const titleId = useId();
  const src = editor.mode === 'create' ? null : editor.profile;
  const [code, setCode] = useState(src?.code ?? '');
  const [rev, setRev] = useState(editor.mode === 'edit' ? src!.hardwareRevision : '');
  const [name, setName] = useState(editor.mode === 'clone' ? '' : src?.name ?? '');
  const [description, setDescription] = useState(src?.description ?? '');
  const [isDefault, setIsDefault] = useState(editor.mode === 'edit' ? src!.isDefault : false);
  const [pins, setPins] = useState<BoardPins>(clonePins(src?.pins ?? TEMPLATE_PINS));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inUse = editor.mode === 'edit' && (src?.controllers ?? 0) > 0;
  const pinErrors = validatePins(pins).errors.length;
  const codeOk = editor.mode !== 'create' || PROFILE_CODE_PATTERN.test(code.trim().toUpperCase());
  const revOk = editor.mode === 'edit' || HW_REVISION_PATTERN.test(rev.trim());

  const save = async () => {
    setError(null);
    if (!codeOk || !revOk || !name.trim() && editor.mode !== 'clone' || pinErrors) { setError('Fix the highlighted fields first.'); return; }
    setBusy(true);
    const r = editor.mode === 'create'
      ? await createBoardProfileApi({ code: code.trim().toUpperCase(), hardwareRevision: rev.trim(), name: name.trim(), description: description.trim() || undefined, isDefault, pins })
      : editor.mode === 'clone'
        ? await cloneBoardProfileApi(src!.id, { hardwareRevision: rev.trim(), ...(name.trim() ? { name: name.trim() } : {}), pins })
        : await updateBoardProfileApi(src!.id, { name: name.trim(), description: description.trim(), isDefault, ...(inUse ? {} : { pins }) });
    setBusy(false);
    if (!r.ok) { setError(r.message); return; }
    onSaved(editor.mode === 'clone' ? `Created ${src!.code} ${rev.trim()}.` : editor.mode === 'create' ? `Created ${code.trim().toUpperCase()} ${rev.trim()}.` : 'Profile updated.');
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-labelledby={titleId} className="w-full max-w-4xl max-h-[92vh] overflow-y-auto rounded-2xl border border-border/50 bg-card/95 shadow-xl p-5 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <h2 id={titleId} className="text-base font-semibold">
            {editor.mode === 'create' ? 'New board profile' : editor.mode === 'clone' ? `New revision of ${src!.code} (from ${src!.hardwareRevision})` : `Edit ${src!.code} ${src!.hardwareRevision}`}
          </h2>
          <button type="button" onClick={onClose} disabled={busy} aria-label="Close" className="p-1 rounded-lg hover:bg-muted/50"><X className="w-4 h-4" /></button>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
          <label className="block"><span className="block text-[11px] text-muted-foreground mb-0.5">Code</span>
            <input className={`${inputCls} font-mono uppercase`} value={code} disabled={editor.mode !== 'create'} aria-invalid={!codeOk} onChange={(e) => setCode(e.target.value)} placeholder="SPACEIOT_4G_IO" /></label>
          <label className="block"><span className="block text-[11px] text-muted-foreground mb-0.5">Hardware revision</span>
            <input className={`${inputCls} font-mono`} value={rev} disabled={editor.mode === 'edit'} aria-invalid={!revOk} onChange={(e) => setRev(e.target.value)} placeholder="v2.0" /></label>
          <label className="block sm:col-span-2"><span className="block text-[11px] text-muted-foreground mb-0.5">Name</span>
            <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} placeholder={editor.mode === 'clone' ? `${src!.name} (new revision)` : 'e.g. Pump controller PCB'} /></label>
          {editor.mode !== 'clone' && (
            <label className="block sm:col-span-3"><span className="block text-[11px] text-muted-foreground mb-0.5">Description</span>
              <input className={inputCls} value={description} onChange={(e) => setDescription(e.target.value)} /></label>
          )}
          {editor.mode !== 'clone' && (
            <label className="inline-flex items-center gap-2 text-sm self-end pb-1.5"><input type="checkbox" checked={isDefault} onChange={(e) => setIsDefault(e.target.checked)} />Default profile</label>
          )}
        </div>
        {inUse && (
          <p className="flex items-start gap-2 text-xs text-amber-800 dark:text-amber-300 rounded-xl border border-amber-500/30 bg-amber-500/5 px-3 py-2">
            <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
            {src!.controllers} controller{src!.controllers === 1 ? ' uses' : 's use'} this revision, so its pins are locked. Clone it to a new hardware revision to change pins.
          </p>
        )}
        <PinEditor pins={pins} setPins={setPins} readOnly={inUse} />
        {error && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="px-4 py-2 text-sm rounded-xl border border-border/50">Cancel</button>
          <button type="button" onClick={save} disabled={busy || pinErrors > 0} className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-xl bg-gradient-to-r from-brand-500 to-cyan-500 text-white disabled:opacity-50">
            {busy && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />} {editor.mode === 'clone' ? 'Create revision' : 'Save'}
          </button>
        </div>
      </div>
    </div>
  );
}

export function BoardProfileLibrary({ canManage }: { canManage: boolean }) {
  const [profiles, setProfiles] = useState<BoardProfileView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [configFor, setConfigFor] = useState<BoardProfileView | null>(null);
  const load = useCallback(async () => {
    const r = await listBoardProfilesApi();
    if (!r.ok) { setError(r.message); return; }
    setError(null);
    setProfiles(r.data.profiles.map(pickProfile).filter((p): p is BoardProfileView => p !== null));
  }, []);
  useEffect(() => { void load(); }, [load]);
  const act = async (fn: () => Promise<{ ok: boolean; message?: string }>, msg: string) => {
    const r = await fn();
    if (!r.ok) { setError((r as { message: string }).message); return; }
    setNotice(msg);
    void load();
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">Each hardware revision has an immutable pin map and a pinout hash that the firmware reports at bootstrap.</p>
        <div className="flex gap-2">
          <button type="button" onClick={() => void load()} className={btn}><RefreshCw className="w-3.5 h-3.5" aria-hidden="true" /> Refresh</button>
          {canManage && <button type="button" onClick={() => setEditor({ mode: 'create' })} className={`${btn} border-brand-500/40`}><Plus className="w-3.5 h-3.5" aria-hidden="true" /> New profile</button>}
        </div>
      </div>
      {notice && <p role="status" className="text-sm text-emerald-700 dark:text-emerald-400">{notice}</p>}
      {error && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</p>}
      {!profiles ? <div className="h-32 rounded-xl bg-muted/20 animate-pulse" aria-busy="true" /> : (
        <ul className="space-y-2">
          {profiles.map((p) => (
            <li key={p.id} className={`rounded-xl border p-3 ${p.status === 'archived' ? 'border-dashed border-border/40 opacity-75' : 'border-border/50 bg-card/60'}`}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 font-semibold text-sm">
                    <CircuitBoard className="w-4 h-4 text-brand-600 dark:text-brand-400" aria-hidden="true" />
                    <span className="font-mono">{p.code}</span>
                    <span className="px-1.5 py-0.5 rounded-md bg-muted/50 font-mono text-xs">{p.hardwareRevision}</span>
                    {p.isDefault && <span className="inline-flex items-center gap-0.5 text-[11px] text-amber-700 dark:text-amber-300"><Star className="w-3 h-3" aria-hidden="true" /> default</span>}
                    {p.status === 'archived' && <span className="text-[11px] uppercase text-muted-foreground">archived</span>}
                  </p>
                  <p className="text-xs text-muted-foreground">{p.name}</p>
                  <p className="text-[11px] text-muted-foreground mt-0.5">
                    Pinout <span className="font-mono text-foreground" title={p.pinoutHash}>{shortHash(p.pinoutHash)}</span>
                    {' · '}DI {p.pins.di.map((x) => x.gpio).join('/')} · DO {p.pins.do.map((x) => x.gpio).join('/')} · AI {p.pins.ai.map((x) => x.gpio).join('/')} · AO {p.pins.ao.map((x) => x.gpio).join('/')} · UART {p.pins.modem.rxGpio}/{p.pins.modem.txGpio}
                    {' · '}{p.controllers ?? 0} controller{p.controllers === 1 ? '' : 's'}
                  </p>
                  {p.warnings.length > 0 && <p className="text-[11px] text-amber-700 dark:text-amber-400">{p.warnings.length} warning{p.warnings.length === 1 ? '' : 's'}: {p.warnings[0].message}</p>}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <button type="button" onClick={() => setConfigFor(p)} className={btn}><FileCode2 className="w-3.5 h-3.5" aria-hidden="true" /> config.h</button>
                  {canManage && (
                    <>
                      <button type="button" onClick={() => setEditor({ mode: 'edit', profile: p })} className={btn}><Pencil className="w-3.5 h-3.5" aria-hidden="true" /> Edit</button>
                      <button type="button" onClick={() => setEditor({ mode: 'clone', profile: p })} className={btn}><Copy className="w-3.5 h-3.5" aria-hidden="true" /> Clone revision</button>
                      {p.status === 'active'
                        ? <button type="button" onClick={() => act(() => updateBoardProfileApi(p.id, { status: 'archived' }), `${p.code} ${p.hardwareRevision} archived.`)} className={btn}><Archive className="w-3.5 h-3.5" aria-hidden="true" /> Archive</button>
                        : <button type="button" onClick={() => act(() => updateBoardProfileApi(p.id, { status: 'active' }), `${p.code} ${p.hardwareRevision} restored.`)} className={btn}><RotateCcw className="w-3.5 h-3.5" aria-hidden="true" /> Restore</button>}
                      {(p.controllers ?? 0) === 0 && (
                        <button type="button" onClick={() => { if (window.confirm(`Delete ${p.code} ${p.hardwareRevision}?`)) void act(() => deleteBoardProfileApi(p.id), `${p.code} ${p.hardwareRevision} deleted.`); }} className={`${btn} text-red-700 dark:text-red-400 border-red-500/30`}>
                          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" /> Delete
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
      {!canManage && <p className="text-xs text-muted-foreground">View only: engineers and administrators manage board profiles.</p>}
      {editor && canManage && <ProfileEditor editor={editor} onClose={() => setEditor(null)} onSaved={(m) => { setEditor(null); setNotice(m); void load(); }} />}
      {configFor && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm" onMouseDown={(e) => { if (e.target === e.currentTarget) setConfigFor(null); }}>
          <div role="dialog" aria-modal="true" aria-label="config.h template" className="w-full max-w-3xl max-h-[92vh] overflow-y-auto rounded-2xl border border-border/50 bg-card/95 shadow-xl p-5 space-y-3">
            <div className="flex items-center justify-between"><h2 className="text-base font-semibold">config.h template — {configFor.code} {configFor.hardwareRevision}</h2>
              <button type="button" onClick={() => setConfigFor(null)} aria-label="Close" className="p-1 rounded-lg hover:bg-muted/50"><X className="w-4 h-4" /></button></div>
            <p className="text-xs text-muted-foreground">Zero-touch batch template. Paste a provisioning token from the Tokens tab before flashing, or use the Register / Issue credentials dialogs for a filled-in file.</p>
            <ConfigHCard input={{ profile: configFor, mode: 'zero-touch' }} />
          </div>
        </div>
      )}
    </div>
  );
}
