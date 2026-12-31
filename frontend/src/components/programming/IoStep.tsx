'use client';

import { useState } from 'react';
import { Boxes, Cpu, Plus, Tags, Trash2 } from 'lucide-react';
import type { PlcSerial } from '@/hooks/usePlcSerial';
import { digitalValue, analogValue, isFresh, readCard } from '@/lib/plcSerial';
import {
  EXPANSION_ADDRESS, MODULE_ADDRESSES, MODULE_CATALOG, PlcChannel, PlcProject, cardModule, customPins, onFirmwarePin, projectChannels, ruleInputs, withCustomPins,
} from '@/lib/plcProject';
import { hardwareCapabilities, hasKnownPins, hardwareOf, variantOf } from '@/lib/plcHardware';
import { DetailCard } from '@/components/controllers/detail/DetailCard';
import type { UpdateProject } from '@/components/programming/ControllerProgramming';
import { MODE_LABEL, PinSummary, PinoutEditor } from '@/components/programming/PinoutEditor';
import { TagInput } from '@/components/programming/TagInput';
import { ConfirmRequest, FIELD, Field, Notice, NoticeTone, SECONDARY, StateChip } from '@/components/programming/ui';

function TagRow({ channel, project, update, value }: {
  channel: PlcChannel; project: PlcProject; update: UpdateProject; value: boolean | number | null | undefined;
}) {
  return (
    <li className="grid gap-2 border-b border-border/50 py-3 last:border-0 sm:grid-cols-[11rem_1fr_auto] sm:items-center sm:gap-4">
      <div className="text-sm">
        <span className="font-mono font-semibold text-foreground">{channel.address}</span>
        <span className="block text-xs text-muted-foreground">{MODE_LABEL[channel.type]}{hasKnownPins(hardwareOf(project)) && ` · GPIO ${channel.gpio}`}</span>
      </div>
      <TagInput address={channel.address} project={project} update={update} />
      {value !== undefined && (typeof value === 'number'
        ? <span className="text-sm font-semibold tabular-nums text-foreground">{value}</span>
        : <StateChip value={value} />)}
    </li>
  );
}

export function IoStep({ serial, now, project, update, onConfirm }: {
  serial: PlcSerial; now: number; project: PlcProject; update: UpdateProject; onConfirm: (r: ConfirmRequest) => void;
}) {
  const [result, setResult] = useState<{ tone: NoticeTone; text: string } | null>(null);
  const [model, setModel] = useState('PROTO-IO');
  const board = variantOf(hardwareOf(project));
  const canUpload = hardwareCapabilities(hardwareOf(project)).usbUpload;
  const connected = serial.status === 'connected';
  const t = serial.telemetry;
  const used = new Set(project.modules.map((m) => m.address));
  // Rules only run on the module at 0x42; the planned modules take the other addresses.
  const free = MODULE_ADDRESSES.find((a) => (a === EXPANSION_ADDRESS) === MODULE_CATALOG[model].supported && !used.has(a));
  const custom = customPins(project);
  const fitsCustom = hasKnownPins(hardwareOf(project));
  // Custom pins are named in the pinout, so only module channels are left for the list below.
  const channels = projectChannels(project).filter((c) => !custom || c.source === 'MODULE');
  const read = (address: string) => (!onFirmwarePin(project, address) ? null : /\.D[IO]\d+$/.test(address) ? digitalValue(t, address, now) : analogValue(t, address, now));

  const readFromCpu = async () => {
    setResult(null);
    try {
      const card = await serial.run(readCard);
      const found = cardModule(card.id, card.profile, card.channels);
      update((p) => ({ ...p, modules: [found, ...p.modules.filter((m) => m.address !== EXPANSION_ADDRESS)] }));
      setResult({ tone: 'success', text: 'The I/O module and its channels were added from the controller.' });
    } catch (e) {
      setResult({ tone: 'error', text: e instanceof Error ? e.message : 'The I/O module could not be read.' });
    }
  };

  return (
    <div className="space-y-4">
      <DetailCard title="Controller type" subtitle="Choose the ready-made channels, or assign the pins yourself." icon={Cpu} className="surface-card">
        <div className="max-w-xl">
          <Field label="Controller" hint={fitsCustom ? 'Your pin assignments are kept when you switch.' : 'The custom pinout is for the ESP32 DevKit V1. Choose that board in step 1 to use it.'}>
            {(f) => (
              <select {...f} className={FIELD} value={custom ? 'custom' : 'preset'} onChange={(e) => { const active = e.target.value === 'custom'; update((p) => withCustomPins(p, active)); }}>
                <option value="preset">{board.name} (Preset controller)</option>
                <option value="custom" disabled={!fitsCustom}>Custom ESP32-WROOM-32 Controller</option>
              </select>
            )}
          </Field>
        </div>
      </DetailCard>

      {custom && <PinoutEditor project={project} update={update} onConfirm={onConfirm} />}
      {custom && <PinSummary project={project} read={connected ? read : undefined} />}

      <DetailCard title="Hardware" subtitle={custom ? 'The controller uses the pins above. Add a module only if one is fitted.' : `The ${canUpload ? board.name : 'ESP32 DevKit V1'} has 2 digital inputs, 2 digital outputs, 2 analog inputs and 2 analog outputs. Add a module only if one is fitted.`} icon={Boxes} className="surface-card">
        <ul className="divide-y divide-border/50">
          <li className="flex items-center justify-between gap-3 py-2 text-sm"><span className="font-semibold text-foreground">{custom ? 'Custom ESP32-WROOM-32 Controller' : board.name}</span><span className="text-muted-foreground">Always included</span></li>
          {project.modules.map((m) => {
            const usedBy = project.rules.filter((r) => [...ruleInputs(r), r.output].some((a) => a.startsWith(`${m.address}.`))).length;
            return (
              <li key={m.address} className="flex flex-wrap items-center justify-between gap-3 py-2 text-sm">
                <div>
                  <span className="font-semibold text-foreground">{MODULE_CATALOG[m.model]?.name ?? m.model}</span>
                  <span className="ml-2 font-mono text-muted-foreground">{m.address}</span>
                  <span className="block text-xs text-muted-foreground">
                    {!MODULE_CATALOG[m.model]?.supported ? 'Planned: counted in the BOM, cannot be used in rules yet' : m.id ? `ID ${m.id}` : 'No module ID recorded'}
                    {usedBy > 0 && ` · used by ${usedBy} rule${usedBy === 1 ? '' : 's'}`}
                  </span>
                </div>
                <button type="button" className={SECONDARY} disabled={usedBy > 0} title={usedBy > 0 ? 'Change or delete the rules that use it first' : undefined}
                  aria-label={`Remove module at ${m.address}`} onClick={() => update((p) => ({ ...p, modules: p.modules.filter((x) => x.address !== m.address) }))}>
                  <Trash2 className="h-4 w-4" aria-hidden="true" />Remove
                </button>
              </li>
            );
          })}
        </ul>
        <div className="mt-4 flex flex-wrap items-end gap-3">
          <div className="min-w-0 basis-72">
            <Field label="Add a module">
              {(f) => (
                <select {...f} className={FIELD} value={model} onChange={(e) => setModel(e.target.value)}>
                  {Object.entries(MODULE_CATALOG).map(([key, m]) => <option key={key} value={key}>{m.name}{m.supported ? '' : ' (planned, BOM only)'}</option>)}
                </select>
              )}
            </Field>
          </div>
          <button type="button" className={SECONDARY} disabled={!free} onClick={() => { if (free) update((p) => ({ ...p, modules: [...p.modules, { model, address: free, id: '' }] })); }}>
            <Plus className="h-4 w-4" aria-hidden="true" />{free ? `Add at ${free}` : 'No free address'}
          </button>
          {connected && <button type="button" className={SECONDARY} disabled={serial.busy} onClick={() => { void readFromCpu(); }}>{serial.busy ? 'Reading…' : 'Read module from controller'}</button>}
        </div>
        {result && <div className="mt-3"><Notice tone={result.tone}>{result.text}</Notice></div>}
      </DetailCard>

      {channels.length > 0 && <DetailCard title={custom ? 'Module channel names' : 'Channel names'} subtitle="Optional. Short names such as Start_Button make the rules easier to read." icon={Tags} className="surface-card">
        {connected && !isFresh(t.ioAt, now) && <p className="mb-2 text-sm text-muted-foreground">Waiting for I/O readings from the controller.</p>}
        <ul>
          {channels.map((c) => (
            <TagRow
              key={`${project.created}:${c.address}`} channel={c} project={project} update={update}
              value={connected ? read(c.address) : undefined}
            />
          ))}
        </ul>
      </DetailCard>}
    </div>
  );
}
