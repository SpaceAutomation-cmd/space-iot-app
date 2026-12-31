'use client';

import { useMemo } from 'react';
import { useSelector } from 'react-redux';
import { CloudCog, Usb } from 'lucide-react';
import type { RootState } from '@/store/store';
import type { PlcSerial } from '@/hooks/usePlcSerial';
import { isFresh } from '@/lib/plcSerial';
import type { PlcProject } from '@/lib/plcProject';
import { hardwareCapabilities, hardwareOf, variantOf, withHardware } from '@/lib/plcHardware';
import { controllerViews } from '@/lib/assetOverview';
import { formatAge } from '@/lib/controllerStatus';
import { ControllerLinkBadge } from '@/components/controllers/ControllerLinkBadge';
import { DetailCard, InfoRow } from '@/components/controllers/detail/DetailCard';
import type { ProgrammingMode, UpdateProject } from '@/components/programming/ControllerProgramming';
import { HardwareSelector, SelectedMcuCard } from '@/components/programming/HardwareSelector';
import { FIELD, Field, Notice, PRIMARY, RadioCard, SECONDARY } from '@/components/programming/ui';

const MODES = [
  { value: 'usb' as const, icon: Usb, title: 'USB cable', text: 'Upload rules to a controller connected to this computer, then watch them run.' },
  { value: 'remote' as const, icon: CloudCog, title: 'Remote / project only', text: 'Write and check rules without a cable, and watch the live I/O of a registered controller.' },
];

export function ConnectStep({ mode, onMode, serial, now, project, update, controllerId, onController }: {
  mode: ProgrammingMode;
  onMode: (m: ProgrammingMode) => void;
  serial: PlcSerial;
  now: number;
  project: PlcProject;
  update: UpdateProject;
  controllerId: string;
  onController: (id: string) => void;
}) {
  const { entries, thresholds, loaded, error } = useSelector((s: RootState) => s.controllers);
  const views = useMemo(() => controllerViews(entries, [], thresholds, now), [entries, thresholds, now]);
  const selected = views.find((v) => v.id === controllerId);
  const { telemetry: t, status } = serial;
  const connected = status === 'connected';
  const hardware = hardwareOf(project);
  const canUpload = hardwareCapabilities(hardware).usbUpload;
  const mismatch = connected && !!project.cpu.id && !!t.cpuId && project.cpu.id !== t.cpuId;

  return (
    <div className="space-y-4">
      <SelectedMcuCard value={hardware} />
      <HardwareSelector value={hardware} onChange={(h) => update((p) => withHardware(p, h))} />

      <fieldset>
        <legend className="mb-2 text-sm font-semibold text-foreground">How do you want to work?</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          {MODES.map(({ value, icon, title, text }) => {
            const unavailable = value === 'usb' && (serial.supported === false || !canUpload);
            return <RadioCard key={value} name="programming-mode" checked={mode === value} disabled={unavailable} title={title} text={text} icon={icon} onSelect={() => onMode(value)} />;
          })}
        </div>
      </fieldset>

      {serial.supported === false && canUpload && (
        <Notice tone="info">This browser cannot use USB controllers. Open this page in Chrome or Edge on a computer to upload. Everything else works here, including .wcplc files.</Notice>
      )}

      {/* A connected controller stays visible in either mode, so it can always be disconnected. */}
      {(mode === 'usb' || connected) && (
        <DetailCard
          title="USB controller" icon={Usb} className="surface-card"
          right={connected
            ? <button type="button" className={SECONDARY} disabled={serial.busy} onClick={() => { void serial.disconnect(); }}>Disconnect</button>
            : <button type="button" className={PRIMARY} disabled={!serial.supported || status === 'connecting'} onClick={() => { void serial.connect(); }}>{status === 'connecting' ? 'Connecting…' : 'Connect controller'}</button>}
        >
          <div className="space-y-3">
            {serial.error && <Notice tone="error">{serial.error}</Notice>}
            {connected ? (
              <dl>
                <InfoRow label="CPU ID"><span className="font-mono">{t.cpuId ?? '—'}</span></InfoRow>
                <InfoRow label="I/O module ID"><span className="font-mono">{t.moduleId ?? '—'}</span></InfoRow>
                <InfoRow label="Status">{isFresh(t.at, now) ? (t.mode === 'RUN' ? 'Running' : 'Stopped') : '—'}</InfoRow>
              </dl>
            ) : (
              <p className="text-sm text-muted-foreground">Plug in the {variantOf(hardware).name}, press Connect controller and pick its port. Connecting may restart the controller.</p>
            )}
            {mismatch && <Notice tone="warning">This project is for the controller with CPU ID {project.cpu.id}, but {t.cpuId} is connected. Upload is blocked until they match.</Notice>}
            {connected && t.cpuId && project.cpu.id !== t.cpuId && (
              <button type="button" className={SECONDARY} onClick={() => { const id = t.cpuId ?? ''; update((p) => ({ ...p, cpu: { ...p.cpu, id } })); }}>
                {project.cpu.id ? 'Use this controller for the project instead' : 'Link this controller to the project'}
              </button>
            )}
            {project.cpu.id && !mismatch && <p className="text-sm text-muted-foreground">Project linked to CPU ID <span className="font-mono text-foreground">{project.cpu.id}</span>.</p>}
          </div>
        </DetailCard>
      )}
      {mode === 'remote' && (
        <DetailCard title="Registered controller" icon={CloudCog} className="surface-card" right={selected && <ControllerLinkBadge state={selected.link} />}>
          <div className="space-y-3">
            <Field label="Controller to monitor" hint="Optional. You can write and save rules without one.">
              {(f) => (
                <select {...f} className={FIELD} value={selected ? controllerId : ''} onChange={(e) => onController(e.target.value)}>
                  <option value="">None</option>
                  {views.map((v) => <option key={v.id} value={v.id}>{v.name}{v.siteLabel ? ` · ${v.siteLabel}` : ''}</option>)}
                </select>
              )}
            </Field>
            {!loaded && !error && <p className="text-sm text-muted-foreground">Loading controllers…</p>}
            {error && <Notice tone="warning">The controller list could not be loaded. You can still edit the project.</Notice>}
            {loaded && !views.length && <p className="text-sm text-muted-foreground">No controllers are registered to you yet.</p>}
            {selected && <p className="text-sm text-muted-foreground">Last reading: {formatAge(selected.ageMs)}</p>}
            <Notice tone="info">Rules cannot be uploaded over the network.{canUpload && ' To load them, connect the controller by USB.'}</Notice>
          </div>
        </DetailCard>
      )}
    </div>
  );
}
