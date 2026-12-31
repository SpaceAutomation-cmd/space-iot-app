'use client';

import type { CSSProperties } from 'react';
import { AlertTriangle, CircuitBoard, ClipboardCheck, Lock } from 'lucide-react';
import type { ChannelType, PlcProject } from '@/lib/plcProject';
import { cpuPinProblem, customPins, pinList, rulesUsing, tagOf, unusedFirmwarePins, withPin } from '@/lib/plcProject';
import { CHANNEL_TYPES, HEADER, HeaderPin, isInputOnly, isUsbSerial, pinAddress, pinChannels, pinModeError, pinWarnings } from '@/lib/plcPinout';
import { DetailCard } from '@/components/controllers/detail/DetailCard';
import type { UpdateProject } from '@/components/programming/ControllerProgramming';
import { TagInput } from '@/components/programming/TagInput';
import { ConfirmRequest, FIELD, Notice, SECONDARY, StateChip } from '@/components/programming/ui';

export const MODE_LABEL: Record<ChannelType, string> = { DI: 'Digital input', DO: 'Digital output', AI: 'Analog input', AO: 'Analog output' };
const MODE_CLASS: Record<ChannelType, string> = {
  DI: 'border-sky-500/50 bg-sky-500/10 text-sky-800 dark:text-sky-300',
  DO: 'border-emerald-500/50 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  AI: 'border-violet-500/50 bg-violet-500/10 text-violet-700 dark:text-violet-300',
  AO: 'border-amber-500/50 bg-amber-500/10 text-amber-800 dark:text-amber-300',
};
const FIXED: Record<string, string> = { EN: 'Reset', GND: 'Ground', VIN: '5 V supply', '3V3': '3.3 V supply' };

function PinRow({ pin, side, row, project, update }: { pin: HeaderPin; side: 'left' | 'right'; row: number; project: PlcProject; update: UpdateProject }) {
  const { gpio, label } = pin;
  const assigned = customPins(project)?.find((p) => p.gpio === gpio);
  const address = assigned && pinAddress(assigned);
  const rules = address ? rulesUsing(project, address) : [];
  const serial = gpio !== undefined && isUsbSerial(gpio);
  const usable = gpio !== undefined && !serial;
  const notes = assigned ? pinWarnings(assigned.gpio, assigned.mode) : [];
  const reversed = side === 'left' ? 'xl:flex-row-reverse' : '';
  return (
    <li
      // From xl up both headers share one grid, so pins that face each other stay level.
      style={{ '--row': row } as CSSProperties}
      className={`min-w-0 border-b border-border/40 py-1.5 last:border-0 xl:[grid-row:var(--row)] ${side === 'left' ? 'xl:col-start-1' : 'xl:col-start-3'}`}
    >
      <div className={`flex min-h-10 flex-wrap items-start gap-2 sm:flex-nowrap ${reversed}`}>
        <span className={`mt-1 inline-flex min-h-8 w-[6.75rem] shrink-0 items-center justify-center rounded-md border px-1.5 text-center font-mono text-xs font-semibold ${
          assigned ? MODE_CLASS[assigned.mode] : usable ? 'border-border bg-card text-foreground' : 'border-dashed border-border bg-secondary/50 text-muted-foreground'}`}>
          {label}
        </span>
        {usable ? (
          <>
            <select
              className={`${FIELD} !w-[5.75rem] shrink-0 !px-2`} value={assigned?.mode ?? ''} disabled={rules.length > 0}
              aria-label={`Use of GPIO${gpio}`} onChange={(e) => { const mode = (e.target.value || null) as ChannelType | null; update((p) => withPin(p, gpio, mode)); }}
            >
              <option value="">Unused</option>
              {CHANNEL_TYPES.map((mode) => {
                const why = pinModeError(gpio, mode);
                return <option key={mode} value={mode} disabled={!!why}>{mode}{why ? ` (${why})` : ''}</option>;
              })}
            </select>
            {address && <div className="min-w-0 basis-full sm:flex-1 sm:basis-0"><TagInput key={`${project.created}:${address}`} address={address} project={project} update={update} /></div>}
            {!address && isInputOnly(gpio) && <p className="flex min-h-10 items-center text-xs text-muted-foreground">Input only</p>}
          </>
        ) : (
          <p className="flex min-h-10 items-center gap-1.5 text-xs text-muted-foreground">
            {serial ? <><Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />Reserved for USB serial</> : FIXED[label]}
          </p>
        )}
      </div>
      {address && (
        <div className="space-y-0.5 pb-1 pt-1 text-xs">
          <p className="text-muted-foreground">
            <span className="font-mono font-semibold text-foreground">{address}</span>
            {isInputOnly(assigned.gpio) && ' · input only'}
            {rules.length > 0 && ` · used by rule ${rules.join(', ')}: change or delete it first to free the pin`}
          </p>
          {notes.map((n) => <p key={n} className="flex items-start gap-1.5 text-amber-800 dark:text-amber-300"><AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />{n}</p>)}
        </div>
      )}
    </li>
  );
}

/** Step 2, custom ESP32: the two pin headers around the board. */
export function PinoutEditor({ project, update, onConfirm }: { project: PlcProject; update: UpdateProject; onConfirm: (r: ConfirmRequest) => void }) {
  const removable = (customPins(project) ?? []).filter((p) => !rulesUsing(project, pinAddress(p)).length);
  const clear = () => update((p) => removable.reduce((next, pin) => withPin(next, pin.gpio, null), p));
  return (
    <DetailCard
      title="ESP32-WROOM-32 pinout" icon={CircuitBoard} className="surface-card" subtitle="30-pin DevKit V1, antenna at the top, USB at the bottom. Choose what each pin does, then name it."
      right={<button type="button" className={SECONDARY} disabled={!removable.length} onClick={() => onConfirm({
        title: `Clear ${removable.length} pin${removable.length === 1 ? '' : 's'}?`, body: 'Their names are removed too. Pins used by rules stay as they are.', action: 'Clear pins', danger: true, onConfirm: clear,
      })}>Clear pins</button>}
    >
      <div className="grid gap-x-3 gap-y-4 md:grid-cols-2 xl:grid-cols-[minmax(0,1fr)_7rem_minmax(0,1fr)] xl:gap-y-0">
        {(['left', 'right'] as const).map((side) => (
          <section key={side} aria-label={`${side === 'left' ? 'Left' : 'Right'} header`} className="min-w-0 xl:contents">
            <h3 className="mb-1 text-xs font-semibold text-muted-foreground xl:hidden">{side === 'left' ? 'Left' : 'Right'} header</h3>
            <ul role="list" className="xl:contents">
              {HEADER[side].map((pin, i) => <PinRow key={pin.label} pin={pin} side={side} row={i + 1} project={project} update={update} />)}
            </ul>
          </section>
        ))}
        <div aria-hidden="true" style={{ gridRow: `1 / ${HEADER.left.length + 1}` }}
          className="hidden flex-col items-center justify-between rounded-xl border-2 border-brand-500/40 bg-brand-500/10 py-3 text-center xl:col-start-2 xl:flex">
          <span className="w-20 rounded-md border border-border bg-secondary px-1 py-6 text-xs font-semibold text-foreground">ESP32-WROOM-32</span>
          <span className="text-xs font-semibold text-muted-foreground">DevKit V1</span>
          <span className="rounded-t-md border border-border bg-secondary px-4 py-2 text-xs font-semibold text-foreground">USB</span>
        </div>
      </div>
    </DetailCard>
  );
}

/** The finished pin list: what to wire, what each channel is called, and whether rules can be uploaded. */
export function PinSummary({ project, read }: { project: PlcProject; read?: (address: string) => boolean | number | null }) {
  const channels = pinChannels(customPins(project) ?? []);
  const warnings = channels.filter((c) => pinWarnings(c.gpio, c.type).length).length;
  const problem = cpuPinProblem(project);
  const unused = pinList(unusedFirmwarePins(project));
  return (
    <DetailCard title="Finalized pins" icon={ClipboardCheck} className="surface-card" subtitle="Use these channels and names for the rules in step 3 and when you set up the points in SCADA.">
      <ul className="mb-4 flex flex-wrap gap-2" aria-label="Assigned pins by type">
        {CHANNEL_TYPES.map((t) => (
          <li key={t} className={`rounded-md border px-2.5 py-1 text-sm font-semibold ${MODE_CLASS[t]}`} title={MODE_LABEL[t]}>{channels.filter((c) => c.type === t).length} {t}</li>
        ))}
      </ul>
      {!channels.length ? <p className="text-sm text-muted-foreground">No pins are assigned yet.</p> : (
        <div className="space-y-4">
          <Notice tone={warnings ? 'warning' : 'success'}>{warnings ? `${warnings} pin${warnings === 1 ? ' has a note' : 's have notes'} to check before wiring.` : 'No pin warnings.'}</Notice>
          <Notice tone={problem ? 'warning' : 'info'}>
            {problem ? `USB rule upload is blocked so that a rule cannot switch the wrong pin. ${problem} Change the pins to match, or write your own firmware.` : 'The pins used by your rules match the rule firmware. That firmware does not operate the other assigned pins: they need your own firmware.'}
          </Notice>
          {unused && <Notice tone="warning">The rule firmware also operates {unused}, which you left unused. Wire nothing to {unused.includes(',') ? 'these pins' : 'this pin'} if you upload rules; step 4 asks you to confirm it.</Notice>}
          <div className="overflow-x-auto">
            <table className="w-full min-w-[36rem] text-left text-sm">
              <thead><tr className="border-b border-border text-xs text-muted-foreground">
                {['Channel', 'Pin', 'Type', 'Name', ...(read ? ['Now'] : []), 'Notes'].map((h) => <th key={h} scope="col" className="py-2 pr-3 font-semibold">{h}</th>)}
              </tr></thead>
              <tbody>
                {channels.map((c) => {
                  const value = read?.(c.address) ?? null;
                  return (
                    <tr key={c.address} className="border-b border-border/50 align-top last:border-0">
                      <th scope="row" className="py-2 pr-3 font-mono font-semibold text-foreground">{c.address}</th>
                      <td className="whitespace-nowrap py-2 pr-3 text-foreground">GPIO{c.gpio}</td>
                      <td className="whitespace-nowrap py-2 pr-3 text-foreground">{MODE_LABEL[c.type]}</td>
                      <td className="break-all py-2 pr-3 text-foreground">{tagOf(project, c.address)}</td>
                      {read && <td className="py-2 pr-3">{typeof value === 'number' ? <span className="tabular-nums text-foreground">{value}</span> : <StateChip value={value} />}</td>}
                      <td className="py-2 text-xs text-muted-foreground">{pinWarnings(c.gpio, c.type).join(' ') || '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </DetailCard>
  );
}
