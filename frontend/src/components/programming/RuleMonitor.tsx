'use client';

import { useMemo, useState } from 'react';
import { useSelector } from 'react-redux';
import { Activity } from 'lucide-react';
import type { RootState } from '@/store/store';
import type { PlcSerial } from '@/hooks/usePlcSerial';
import { digitalValue, isFresh, ruleState } from '@/lib/plcSerial';
import type { RuleState } from '@/lib/plcSerial';
import { PlcProject, PlcRule, describeRule, isDeployed, onFirmwarePin, projectChannels, ruleCondition, tagOf } from '@/lib/plcProject';
import { controllerViews } from '@/lib/assetOverview';
import type { ControllerListEntry } from '@/store/slices/controllerSlice';
import { ControllerLinkBadge } from '@/components/controllers/ControllerLinkBadge';
import { DetailCard } from '@/components/controllers/detail/DetailCard';
import { StateChip } from '@/components/programming/ui';

type Read = (address: string) => boolean | null;

/** Value a registered controller reported for a CPU channel. It has no expansion module, so 0x42 is unknown. */
export function reportedValue(entry: ControllerListEntry | undefined, current: boolean, address: string): boolean | null {
  const m = /^CPU\.(DI|DO)(\d)$/.exec(address);
  const state = entry?.live?.state;
  if (!m || !current || !state) return null;
  return (m[1] === 'DI' ? state.di : state.do)[Number(m[2]) - 1] ?? null;
}

const detail = (rule: PlcRule, s: RuleState | null): string => {
  if (!s) return '—';
  if (rule.kind === 'CTU') return `Count ${s.count} of ${rule.targetCount}`;
  if (rule.kind === 'LATCH') return s.out ? 'Latched' : 'Not latched';
  return s.remainMs > 0 ? `${(s.remainMs / 1000).toFixed(1)} s left` : '—';
};

function RuleTable({ project, read, stateOf }: { project: PlcProject; read: Read; stateOf?: (index: number) => RuleState | null }) {
  if (!project.rules.length) return <p className="text-sm text-muted-foreground">Add rules in step 3 to watch them here.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[34rem] text-left text-sm">
        <thead><tr className="border-b border-border text-xs text-muted-foreground">
          <th scope="col" className="py-2 pr-3 font-semibold">Rule</th>
          <th scope="col" className="py-2 pr-3 font-semibold">Condition now</th>
          {stateOf && <th scope="col" className="py-2 pr-3 font-semibold">Timer / counter</th>}
          {stateOf && <th scope="col" className="py-2 pr-3 font-semibold">Rule result</th>}
          <th scope="col" className="py-2 font-semibold">Output command</th>
        </tr></thead>
        <tbody>
          {project.rules.map((r, i) => {
            const s = stateOf?.(i) ?? null;
            return (
              <tr key={r.output} className="border-b border-border/50 last:border-0">
                <td className="py-2 pr-3 text-foreground">{describeRule(project, r)}</td>
                <td className="py-2 pr-3"><StateChip value={s ? s.condition : ruleCondition(r, read)} on="True" off="False" /></td>
                {stateOf && <td className="py-2 pr-3 tabular-nums text-foreground">{detail(r, s)}</td>}
                {stateOf && <td className="py-2 pr-3"><StateChip value={s ? s.out : null} /></td>}
                <td className="py-2"><StateChip value={read(r.output)} /></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function IoGrid({ project, read }: { project: PlcProject; read: Read }) {
  const digital = projectChannels(project).filter((c) => c.type === 'DI' || c.type === 'DO');
  return (
    <ul className="mt-4 grid grid-cols-1 gap-2 min-[420px]:grid-cols-2 lg:grid-cols-4">
      {digital.map((c) => (
        <li key={c.address} className="flex items-center justify-between gap-2 rounded-lg border border-border/60 px-3 py-2">
          <span className="min-w-0"><span className="block truncate text-sm font-medium text-foreground" title={tagOf(project, c.address)}>{tagOf(project, c.address)}</span><span className="font-mono text-xs text-muted-foreground">{c.address}</span></span>
          <StateChip value={read(c.address)} />
        </li>
      ))}
    </ul>
  );
}

export function RuleMonitor({ serial, now, project, controllerId }: { serial: PlcSerial; now: number; project: PlcProject; controllerId: string }) {
  const { entries, thresholds } = useSelector((s: RootState) => s.controllers);
  const [picked, setPicked] = useState<string[]>(() => (controllerId ? [controllerId] : []));
  const views = useMemo(() => controllerViews(entries, [], thresholds, now), [entries, thresholds, now]);
  const connected = serial.status === 'connected';
  const t = serial.telemetry;
  const live = connected && isFresh(t.at, now);
  // Rule states come numbered: they describe THESE rules only when this program is the one on the controller.
  // A custom channel on another pin than the firmware's has no reading.
  const read: Read = (a) => (onFirmwarePin(project, a) ? digitalValue(t, a, now) : null);
  const verified = isDeployed(project) && project.deployment?.cpuId === t.cpuId;

  return (
    <div className="space-y-4">
      {connected && (
        <DetailCard
          title="USB controller" icon={Activity} className="surface-card"
          subtitle="Outputs show what the controller commands, not measured voltage."
          right={<StateChip value={live ? t.mode === 'RUN' : null} on="Running" off="Stopped" />}
        >
          {!live && <p className="mb-3 text-sm text-muted-foreground">No current readings from the controller.</p>}
          {live && t.error && <p className="mb-3 text-sm text-foreground">Controller message: <span className="font-mono">{t.error}</span></p>}
          {!verified && project.rules.length > 0 && <p className="mb-3 text-sm text-muted-foreground">Timer, counter and rule results appear after this project is uploaded and verified on this controller.</p>}
          <RuleTable project={project} read={read} stateOf={(i) => (verified ? ruleState(t, i, now) : null)} />
          <IoGrid project={project} read={read} />
        </DetailCard>
      )}

      <DetailCard title="Registered controllers" icon={Activity} className="surface-card" subtitle="Compare the rules with the live inputs of your 4G controllers. Those controllers do not run the rules.">
        {!views.length && <p className="text-sm text-muted-foreground">No registered controllers to show.</p>}
        <div role="group" aria-label="Controllers to monitor" className="flex max-h-48 flex-wrap gap-2 overflow-y-auto p-0.5">
          {views.map((v) => {
            const on = picked.includes(v.id);
            return (
              <button key={v.id} type="button" aria-pressed={on} onClick={() => setPicked((p) => (on ? p.filter((x) => x !== v.id) : [...p, v.id]))}
                className={`min-h-9 rounded-full border px-3 py-1 text-sm font-medium text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 ${on ? 'border-brand-500 bg-brand-500/15' : 'border-border bg-card hover:bg-secondary'}`}>
                {v.name}
              </button>
            );
          })}
        </div>
      </DetailCard>

      {views.filter((v) => picked.includes(v.id)).map((v) => {
        const entry = entries.find((e) => e.device._id === v.id);
        const reported: Read = (a) => reportedValue(entry, v.link === 'live', a);
        return (
          <DetailCard key={v.id} title={v.name} icon={Activity} className="surface-card" right={<ControllerLinkBadge state={v.link} />}
            subtitle={v.link === 'live' ? 'CPU.DI1 is compared with this controller’s DI1, and so on.' : 'No current readings, so values are shown as —.'}>
            <RuleTable project={project} read={reported} />
            <IoGrid project={project} read={reported} />
          </DetailCard>
        );
      })}
    </div>
  );
}
