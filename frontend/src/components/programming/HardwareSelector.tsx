'use client';

import { CheckCircle2, CircleAlert, CircleSlash, CircuitBoard, Cpu, FilePen, Usb } from 'lucide-react';
import { COMMS, COMM_IDS, COMM_VARIANTS, CommId, MCUS, MCU_IDS, McuId, PlcHardware, Support, VARIANTS, commName, commVariantOf, hardwareBom, hardwareCapabilities, hardwareName, usesOwnWifi, variantOf, voltsOf } from '@/lib/plcHardware';
import { DetailCard, InfoRow } from '@/components/controllers/detail/DetailCard';
import { FIELD, Field } from '@/components/programming/ui';

const SUPPORT: Record<Support, { label: string; icon: typeof CheckCircle2; cls: string }> = {
  yes: { label: 'Available', icon: CheckCircle2, cls: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' },
  custom: { label: 'Own firmware needed', icon: CircleAlert, cls: 'border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300' },
  no: { label: 'Not available', icon: CircleSlash, cls: 'border-border bg-secondary/60 text-foreground' },
};

function Capability({ title, support, text }: { title: string; support: Support; text: string }) {
  const { label, icon: Icon, cls } = SUPPORT[support];
  return (
    <div className="rounded-lg border border-border/60 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-semibold text-foreground">{title}</h4>
        <span className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs font-semibold ${cls}`}><Icon className="h-3.5 w-3.5" aria-hidden="true" />{label}</span>
      </div>
      <p className="mt-1.5 text-sm text-muted-foreground">{text}</p>
    </div>
  );
}

/** The hardware in use, at the top of step 1: board, communication module, what they can do and what to buy. */
export function SelectedMcuCard({ value }: { value: PlcHardware }) {
  const variant = variantOf(value);
  const { usbUpload, cloud } = hardwareCapabilities(value);
  const link = commVariantOf(value);
  const LinkIcon = SUPPORT[cloud].icon;
  const ModeIcon = usbUpload ? Usb : FilePen;
  return (
    <section aria-label="Selected MCU" className="surface-card flex flex-wrap items-start gap-4 rounded-xl border border-brand-500/40 bg-card/60 p-4 sm:p-5">
      <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-brand-500/10 text-brand-700 dark:text-brand-300"><Cpu className="h-6 w-6" aria-hidden="true" /></span>
      <div className="min-w-0 flex-1 basis-56">
        <p className="text-xs font-semibold text-muted-foreground">Selected MCU · {MCUS[value.mcu].name} family</p>
        <h2 className="text-lg font-bold text-foreground">{variant.name}</h2>
        <p className="text-sm text-muted-foreground">{variant.chip} · {voltsOf(value)} logic</p>
      </div>
      <div className="min-w-0 flex-1 basis-56">
        <p className="text-xs font-semibold text-muted-foreground">Mode</p>
        <span className={`mt-1 inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-sm font-semibold ${SUPPORT[usbUpload ? 'yes' : 'custom'].cls}`}>
          <ModeIcon className="h-3.5 w-3.5" aria-hidden="true" />{usbUpload ? 'USB rule upload' : 'Draft / project only'}
        </span>
        <p className="mt-1 text-sm text-muted-foreground">{usbUpload ? 'Rules can be uploaded and verified.' : 'Upload stays off until firmware exists for this board.'}</p>
      </div>
      <div className="min-w-0 flex-1 basis-56">
        <p className="text-xs font-semibold text-muted-foreground">Communication</p>
        <p className="mt-1 break-words text-sm font-semibold text-foreground">{usesOwnWifi(value) ? 'Built-in Wi-Fi' : commName(value)}</p>
        {link && !usesOwnWifi(value) && <p className="text-sm text-muted-foreground">{link.chip}</p>}
        {link && (
          <span className={`mt-1 inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs font-semibold ${SUPPORT[cloud].cls}`}>
            <LinkIcon className="h-3.5 w-3.5" aria-hidden="true" />{cloud === 'yes' ? 'Cloud I/O available' : SUPPORT[cloud].label}
          </span>
        )}
      </div>
      <div className="min-w-0 flex-1 basis-56">
        <p className="text-xs font-semibold text-muted-foreground">BOM</p>
        <ul className="mt-1 space-y-1 text-sm">
          {hardwareBom(value).map((r) => <li key={r.part} className="break-words"><span className="font-mono font-semibold text-foreground">{r.part}</span><span className="block text-muted-foreground">{r.description}</span></li>)}
        </ul>
      </div>
    </section>
  );
}

/** Step 1: MCU family and board + communication module, and what that pair can do. */
export function HardwareSelector({ value, onChange }: { value: PlcHardware; onChange: (h: PlcHardware) => void }) {
  const can = hardwareCapabilities(value);
  // A changed type starts at its own first entry; the other half of the pair is kept.
  const board = value.variant ? { variant: value.variant } : {};
  const link = value.commVariant ? { commVariant: value.commVariant } : {};
  const modules = COMM_VARIANTS[value.comm];
  return (
    <DetailCard title="Hardware" subtitle="Choose the board, then how it connects." icon={CircuitBoard} className="surface-card">
      <div className="grid gap-x-5 gap-y-4 md:grid-cols-2">
        <div className="min-w-0 space-y-4">
          <Field label="MCU family" hint={MCUS[value.mcu].detail}>
            {(f) => (
              <select {...f} className={FIELD} value={value.mcu} onChange={(e) => onChange({ mcu: e.target.value as McuId, comm: value.comm, ...link })}>
                {MCU_IDS.map((mcu) => <option key={mcu} value={mcu}>{MCUS[mcu].name}</option>)}
              </select>
            )}
          </Field>
          <Field label={`${MCUS[value.mcu].name} board`} hint="Draft boards can be planned, saved and listed in the BOM, but not programmed yet.">
            {(f) => (
              <select {...f} className={FIELD} value={variantOf(value).id} onChange={(e) => onChange({ ...value, variant: e.target.value })}>
                {VARIANTS[value.mcu].map((v) => (
                  <option key={v.id} value={v.id}>{v.name}{v.name === v.chip ? '' : ` (${v.chip})`} – {v.ruleFirmware ? 'USB upload' : 'draft only'}</option>
                ))}
              </select>
            )}
          </Field>
        </div>
        <div className="min-w-0 space-y-4">
          <Field label="Communication module" hint={value.comm === 'wifi' ? (usesOwnWifi(value) ? 'Built into this board' : 'External module') : COMMS[value.comm].detail}>
            {(f) => (
              <select {...f} className={FIELD} value={value.comm} onChange={(e) => onChange({ mcu: value.mcu, comm: e.target.value as CommId, ...board })}>
                {COMM_IDS.map((comm) => <option key={comm} value={comm}>{COMMS[comm].name}</option>)}
              </select>
            )}
          </Field>
          {modules.length > 0 && (
            <Field label={`${COMMS[value.comm].name} model`} hint="Own firmware = the platform can receive the data, but SpaceIoT has no firmware for this pair.">
              {(f) => (
                <select {...f} className={FIELD} value={commVariantOf(value)?.id} onChange={(e) => onChange({ ...value, commVariant: e.target.value })}>
                  {modules.map((m) => {
                    const option = { ...value, commVariant: m.id };
                    const label = usesOwnWifi(option) ? 'Built-in Wi-Fi' : m === modules[0] ? 'Not chosen yet' : `${m.name} (${m.chip})`;
                    return <option key={m.id} value={m.id}>{label} – {hardwareCapabilities(option).cloud === 'yes' ? 'SpaceIoT firmware' : 'own firmware'}</option>;
                  })}
                </select>
              )}
            </Field>
          )}
        </div>
      </div>
      <section aria-label="What this combination can do" aria-live="polite" className="mt-5 border-t border-border/60 pt-4">
        <h3 className="mb-3 text-sm font-semibold text-foreground">{hardwareName(value)}</h3>
        <div className="grid gap-3 lg:grid-cols-2">
          <Capability title="Rule upload over USB" support={can.usbUpload ? 'yes' : 'no'} text={can.upload} />
          <Capability title="Cloud sync (I/O, not rules)" support={can.cloud} text={can.cloudText} />
        </div>
        <dl className="mt-3">
          <InfoRow label="Connection">{can.transport}</InfoRow>
          <InfoRow label="I/O">{can.io}</InfoRow>
          <InfoRow label="Rules">{can.rules}</InfoRow>
          {can.notes.length > 0 && <InfoRow label="Module notes">{can.notes.join(' ')}</InfoRow>}
        </dl>
      </section>
    </DetailCard>
  );
}
