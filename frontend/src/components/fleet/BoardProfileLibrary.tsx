'use client';

/**
 * SCADA › Provisioning › Board Pinout Library. Versioned board profiles, each an MCU and a 4G module
 * from the 10 × 10 catalog (lib/hardwareCatalog.ts): everyone sees them; engineers / admins create,
 * edit (MCU, module and pins only while unused), clone a new hardware revision, archive and delete.
 * Pin problems are checked live with the selected MCU's rules (ESP32 flash GPIO 6–11 and input-only
 * 34–39, ATmega328P D0/D1 serial, PWM-only AO, Mega / STM32 hardware UARTs …); the server
 * validates again and computes the pinoutHash. Pins can be typed as numbers or names (D7, A0, PA9).
 */
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { AlertTriangle, Archive, CircuitBoard, Copy, FileCode2, Loader2, Pencil, Plus, RefreshCw, RotateCcw, Star, Trash2, X } from 'lucide-react';
import {
  BoardPins, BoardProfileView, HW_REVISION_PATTERN, PROFILE_CODE_PATTERN, PinIssue, TEMPLATE_PINS, ioCountsOfPins, issuesByField, pickProfile, shortHash, templatePinsFor, validatePins,
} from '@/lib/boardProfiles';
import { IO_KINDS, ioSummary } from '@/lib/controllerChannels';
import type { IoKind } from '@/lib/controllerChannels';
import { IO_PRESETS, addIoChannel, detectIoPreset, pinsForPreset, removeIoChannel } from '@/lib/firmwareTemplates';
import {
  DEFAULT_MCU, DEFAULT_MODEM, MCU_CATALOG, MCU_IDS, MODEM_CATALOG, MODEM_IDS, parsePin, pinLabel,
} from '@/lib/hardwareCatalog';
import type { McuId, ModemId } from '@/lib/hardwareCatalog';
import { cloneBoardProfileApi, createBoardProfileApi, deleteBoardProfileApi, listBoardProfilesApi, updateBoardProfileApi } from '@/lib/provisioningApi';
import { ConfigHCard } from './ConfigHCard';

const inputCls = 'w-full min-w-0 px-2 py-1.5 text-sm bg-card/80 border border-border/50 rounded-lg outline-none focus:border-brand-500/40 aria-[invalid=true]:border-red-500/70 aria-[invalid=true]:bg-red-500/5 disabled:opacity-60 dark:[color-scheme:dark]';
const btn = 'inline-flex items-center gap-1 px-2 py-1 text-xs rounded-lg border border-border/50 hover:bg-muted/40 disabled:opacity-50';

type Editor = { mode: 'create' } | { mode: 'edit'; profile: BoardProfileView } | { mode: 'clone'; profile: BoardProfileView };
const clonePins = (p: BoardPins): BoardPins => JSON.parse(JSON.stringify(p));

/** Pin field: a number or a pin name for the MCU (D7, A0, PA9, GP16); the resolved name is shown under it. */
function GpioInput({ value, onChange, issues, disabled, label, mcu }: { value: number | null | undefined; onChange: (v: number | null) => void; issues?: PinIssue[]; disabled?: boolean; label: string; mcu: McuId }) {
  const [text, setText] = useState(value === null || value === undefined ? '' : String(value));
  useEffect(() => { setText((t) => (value === null || value === undefined ? '' : parsePin(mcu, t) === value ? t : String(value))); }, [value, mcu]);
  const named = typeof value === 'number' && Number.isInteger(value) ? pinLabel(mcu, value) : null;
  return (
    <span className="block min-w-0">
      <input
        aria-label={label} className={`${inputCls} font-mono tabular-nums`} value={text} disabled={disabled}
        aria-invalid={!!issues?.length} title={[named, ...(issues?.map((i) => i.message) ?? [])].filter(Boolean).join('\n')}
        // Unknown names stay NaN so the live validation flags them (GPIO_INVALID).
        onChange={(e) => { setText(e.target.value); onChange(e.target.value.trim() === '' ? null : parsePin(mcu, e.target.value)); }}
      />
      {named && named !== `GPIO ${value}` && <span className="block text-[10px] text-muted-foreground font-mono">{named}</span>}
    </span>
  );
}

function PinEditor({ pins, setPins, readOnly, mcu, modem }: { pins: BoardPins; setPins: (p: BoardPins) => void; readOnly: boolean; mcu: McuId; modem: ModemId }) {
  const v = useMemo(() => validatePins(pins, mcu), [pins, mcu]);
  const spec = MCU_CATALOG[mcu];
  const byField = useMemo(() => issuesByField([...v.errors]), [v]);
  const set = (fn: (p: BoardPins) => void) => { const next = clonePins(pins); fn(next); setPins(next); };
  const row = 'grid grid-cols-[3.2rem_5rem_1fr] items-center gap-2';
  const counts = ioCountsOfPins(pins);
  const preset = detectIoPreset(counts, mcu);
  const [addError, setAddError] = useState<string | null>(null);
  const add = (kind: IoKind) => {
    const next = addIoChannel(pins, kind, mcu);
    if (!next) { setAddError(`No free ${spec.name} pin left for another ${kind.toUpperCase()} channel (or the ${kind.toUpperCase()} limit is reached).`); return; }
    setAddError(null);
    setPins(next);
  };
  const remove = (kind: IoKind) => { setAddError(null); setPins(removeIoChannel(pins, kind)); };
  const groupHead = (kind: IoKind, title: string) => (
    <legend className="px-1 text-xs font-semibold flex items-center gap-2">
      <span>{title} ({counts[kind]})</span>
      {!readOnly && (
        <span className="inline-flex gap-1">
          <button type="button" className={btn} aria-label={`Add ${kind.toUpperCase()} channel`} onClick={() => add(kind)}>+</button>
          <button type="button" className={btn} aria-label={`Remove last ${kind.toUpperCase()} channel`} disabled={counts[kind] === 0} onClick={() => remove(kind)}>−</button>
        </span>
      )}
    </legend>
  );
  const none = (kind: IoKind) => counts[kind] === 0 && <p className="text-[11px] text-muted-foreground">No {kind.toUpperCase()} channels.</p>;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2" data-testid="io-preset-row">
        <span className="text-xs font-semibold">I/O profile</span>
        {IO_PRESETS.map((p) => (
          <button
            key={p.id} type="button" title={p.hint} disabled={readOnly} aria-pressed={preset === p.id}
            className={`${btn} ${preset === p.id ? 'border-brand-500/60 bg-brand-500/10 font-semibold' : ''}`}
            onClick={() => { setAddError(null); setPins(pinsForPreset(p.id, mcu, pins)); }}
          >{p.label}</button>
        ))}
        <span className="ml-auto rounded-full border border-border/50 px-2 py-0.5 text-[11px] font-mono tabular-nums" data-testid="io-summary-pill">{ioSummary(counts)}</span>
      </div>
      {addError && <p role="status" className="text-[11px] text-amber-700 dark:text-amber-400">{addError}</p>}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <fieldset className="rounded-xl border border-border/40 p-3 space-y-1.5" disabled={readOnly}>
          {groupHead('di', 'Digital inputs')}
          {none('di')}
          {pins.di.map((p, i) => (
            <div key={p.channel} className={row}>
              <span className="text-xs font-semibold text-muted-foreground">{p.channel}</span>
              <GpioInput mcu={mcu} label={`${p.channel} GPIO`} value={p.gpio} issues={[...(byField[`di.${i}.gpio`] ?? [])]} disabled={readOnly} onChange={(g) => set((x) => { x.di[i].gpio = g as number; })} />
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
          {groupHead('do', 'Digital outputs')}
          {none('do')}
          {pins.do.map((p, i) => (
            <div key={p.channel} className={row}>
              <span className="text-xs font-semibold text-muted-foreground">{p.channel}</span>
              <GpioInput mcu={mcu} label={`${p.channel} GPIO`} value={p.gpio} issues={byField[`do.${i}.gpio`]} disabled={readOnly} onChange={(g) => set((x) => { x.do[i].gpio = g as number; })} />
              <label className="inline-flex items-center gap-1 text-[11px]"><input type="checkbox" checked={!!p.activeLow} onChange={(e) => set((x) => { x.do[i].activeLow = e.target.checked || undefined; })} />active LOW</label>
            </div>
          ))}
        </fieldset>
        <fieldset className="rounded-xl border border-border/40 p-3 space-y-1.5" disabled={readOnly}>
          {groupHead('ai', 'Analog inputs')}
          {none('ai')}
          {pins.ai.map((p, i) => (
            <div key={p.channel} className={row}>
              <span className="text-xs font-semibold text-muted-foreground">{p.channel}</span>
              <GpioInput mcu={mcu} label={`${p.channel} GPIO`} value={p.gpio} issues={byField[`ai.${i}.gpio`]} disabled={readOnly} onChange={(g) => set((x) => { x.ai[i].gpio = g as number; })} />
              <span className="text-[11px]">ADC</span>
            </div>
          ))}
        </fieldset>
        <fieldset className="rounded-xl border border-border/40 p-3 space-y-1.5" disabled={readOnly}>
          {groupHead('ao', 'Analog outputs')}
          {none('ao')}
          {pins.ao.map((p, i) => (
            <div key={p.channel} className={row}>
              <span className="text-xs font-semibold text-muted-foreground">{p.channel}</span>
              <GpioInput mcu={mcu} label={`${p.channel} GPIO`} value={p.gpio} issues={byField[`ao.${i}.gpio`]} disabled={readOnly} onChange={(g) => set((x) => { x.ao[i].gpio = g as number; })} />
              <span className="text-[11px]">{spec.ao.kind === 'dac' ? 'DAC' : 'PWM'}</span>
            </div>
          ))}
        </fieldset>
        <fieldset className="rounded-xl border border-border/40 p-3 space-y-1.5" disabled={readOnly}>
          <legend className="px-1 text-xs font-semibold">{MODEM_CATALOG[modem].name} modem</legend>
          {([['rxGpio', 'RX (← modem TX)'], ['txGpio', 'TX (→ modem RX)'], ['pwrKeyGpio', 'PWRKEY (optional)'], ['statusGpio', 'STATUS (optional)']] as const).map(([k, label]) => (
            <div key={k} className={row}>
              <span className="text-[11px] font-semibold text-muted-foreground col-span-1">{k.replace('Gpio', '').toUpperCase()}</span>
              <GpioInput mcu={mcu} label={label} value={pins.modem[k]} issues={byField[`modem.${k}`]} disabled={readOnly} onChange={(g) => set((x) => { (x.modem as any)[k] = g; })} />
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
  const [mcu, setMcu] = useState<McuId>(src?.mcu ?? DEFAULT_MCU);
  const [modem, setModem] = useState<ModemId>(src?.modem ?? DEFAULT_MODEM);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inUse = editor.mode === 'edit' && (src?.controllers ?? 0) > 0;
  const pinErrors = validatePins(pins, mcu).errors.length;
  const spec = MCU_CATALOG[mcu];
  const template = templatePinsFor(mcu);
  const changeMcu = (next: McuId) => {
    setMcu(next);
    // A new profile starts from the MCU's reference map when there is one.
    const t = templatePinsFor(next);
    if (editor.mode === 'create' && t) setPins(clonePins(t));
  };
  const codeOk = editor.mode !== 'create' || PROFILE_CODE_PATTERN.test(code.trim().toUpperCase());
  const revOk = editor.mode === 'edit' || HW_REVISION_PATTERN.test(rev.trim());

  const save = async () => {
    setError(null);
    if (!codeOk || !revOk || !name.trim() && editor.mode !== 'clone' || pinErrors) { setError('Fix the highlighted fields first.'); return; }
    setBusy(true);
    const r = editor.mode === 'create'
      ? await createBoardProfileApi({ code: code.trim().toUpperCase(), hardwareRevision: rev.trim(), name: name.trim(), mcu, modem, description: description.trim() || undefined, isDefault, pins })
      : editor.mode === 'clone'
        ? await cloneBoardProfileApi(src!.id, { hardwareRevision: rev.trim(), ...(name.trim() ? { name: name.trim() } : {}), mcu, modem, pins })
        : await updateBoardProfileApi(src!.id, { name: name.trim(), description: description.trim(), isDefault, ...(inUse ? {} : { mcu, modem, pins }) });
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
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="block"><span className="block text-[11px] text-muted-foreground mb-0.5">MCU</span>
            <select aria-label="MCU" className={inputCls} value={mcu} disabled={inUse} onChange={(e) => changeMcu(e.target.value as McuId)}>
              {MCU_IDS.map((id) => <option key={id} value={id}>{MCU_CATALOG[id].name}{MCU_CATALOG[id].library === 'experimental' ? ' — experimental' : ''}</option>)}
            </select></label>
          <label className="block"><span className="block text-[11px] text-muted-foreground mb-0.5">4G module</span>
            <select aria-label="4G module" className={inputCls} value={modem} disabled={inUse} onChange={(e) => setModem(e.target.value as ModemId)}>
              {MODEM_IDS.map((id) => <option key={id} value={id}>{MODEM_CATALOG[id].name} ({MODEM_CATALOG[id].lteCategory})</option>)}
            </select></label>
          <p className="sm:col-span-2 text-[11px] text-muted-foreground" data-testid="mcu-summary">
            {spec.family.toUpperCase()} · {spec.logicVolts} V logic · storage {spec.storage.toUpperCase()} · FQBN <span className="font-mono">{spec.fqbn}</span> ·{' '}
            {spec.hasWifiMac ? 'bootstrap identity: MAC + IMEI' : 'no Wi-Fi MAC — bootstrap identity: IMEI + ICCID'}
            {[...spec.notes, ...MODEM_CATALOG[modem].notes].map((n) => <span key={n} className="block">{n}</span>)}
            {template && !inUse && (
              <button type="button" onClick={() => setPins(clonePins(template))} className="mt-1 underline underline-offset-2">Load the {spec.id} reference pin map</button>
            )}
          </p>
        </div>
        {inUse && (
          <p className="flex items-start gap-2 text-xs text-amber-800 dark:text-amber-300 rounded-xl border border-amber-500/30 bg-amber-500/5 px-3 py-2">
            <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
            {src!.controllers} controller{src!.controllers === 1 ? ' uses' : 's use'} this revision, so its MCU, 4G module and pins are locked. Clone it to a new hardware revision to change them.
          </p>
        )}
        <PinEditor pins={pins} setPins={setPins} readOnly={inUse} mcu={mcu} modem={modem} />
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
                  <p className="flex flex-wrap gap-1.5 mt-0.5 text-[11px]">
                    <span className="px-1.5 py-0.5 rounded-md border border-border/50">MCU {MCU_CATALOG[p.mcu].name}</span>
                    <span className="px-1.5 py-0.5 rounded-md border border-border/50">4G {MODEM_CATALOG[p.modem].name}</span>
                    {!p.hasWifiMac && <span className="px-1.5 py-0.5 rounded-md border border-sky-500/30 text-sky-700 dark:text-sky-300">IMEI + ICCID identity</span>}
                  </p>
                  <p className="text-[11px] text-muted-foreground mt-0.5">
                    Pinout <span className="font-mono text-foreground" title={p.pinoutHash}>{shortHash(p.pinoutHash)}</span>
                    {' · '}<span data-testid="profile-io-summary">{ioSummary(ioCountsOfPins(p.pins))}</span>
                    {IO_KINDS.filter((k) => p.pins[k].length > 0).map((k) => ` · ${k.toUpperCase()} ${p.pins[k].map((x) => pinLabel(p.mcu, x.gpio)).join('/')}`).join('')} · UART {pinLabel(p.mcu, p.pins.modem.rxGpio)}/{pinLabel(p.mcu, p.pins.modem.txGpio)}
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
