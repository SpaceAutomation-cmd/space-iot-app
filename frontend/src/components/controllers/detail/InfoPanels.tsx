'use client';

import { memo } from 'react';
import { Info, Stethoscope } from 'lucide-react';
import type { ControllerLinkState, ControllerThresholds } from '@/lib/controllerStatus';
import { formatAge } from '@/lib/controllerStatus';
import { ControllerLinkBadge, NotReported } from '../ControllerLinkBadge';
import { DetailCard, InfoRow } from './DetailCard';

const abs = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : null);

interface DiagnosticsProps {
  link: ControllerLinkState;
  socketConnected: boolean;
  brokerConnected: boolean;
  ageMs: number | null;
  lastTelemetryAt: string | null;
  uptime: string | null;
  rejectedTelemetryCount: number;
  lastRebootDetectedAt: string | null;
  thresholds: ControllerThresholds;
}

/** Backend-supported diagnostics only — no RSSI, SIM, registration or invented values. */
function DiagnosticsPanelImpl(p: DiagnosticsProps) {
  return (
    <DetailCard title="Communication Diagnostics" icon={Stethoscope} subtitle="Values observed by the SpaceIoT backend.">
      <dl>
        <InfoRow label="Controller link"><ControllerLinkBadge state={p.link} /></InfoRow>
        <InfoRow label="Live updates (this page)">
          <span className={p.socketConnected ? 'text-emerald-700 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-400'}>{p.socketConnected ? 'Connected' : 'Reconnecting…'}</span>
        </InfoRow>
        <InfoRow label="Backend MQTT connection">
          <span className={p.brokerConnected ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-700 dark:text-red-400'}>{p.brokerConnected ? 'Connected' : 'Disconnected'}</span>
        </InfoRow>
        <InfoRow label="Telemetry age">
          <span className="tabular-nums">{p.ageMs === null ? <NotReported label="Never" /> : formatAge(p.ageMs)}</span>
        </InfoRow>
        <InfoRow label="Last telemetry">{abs(p.lastTelemetryAt) ?? <NotReported label="Never" />}</InfoRow>
        <InfoRow label="Uptime (as reported)"><span className="tabular-nums">{p.uptime ?? <NotReported label="—" />}</span></InfoRow>
        <InfoRow label="Rejected telemetry messages"><span className="tabular-nums">{p.rejectedTelemetryCount}</span></InfoRow>
        <InfoRow label="Last restart detected">{abs(p.lastRebootDetectedAt) ?? <span className="text-muted-foreground">None detected</span>}</InfoRow>
        <InfoRow label="Link thresholds">
          <span className="text-muted-foreground text-xs">
            Online ≤ {p.thresholds.liveMaxAgeMs / 1000} s · Offline &gt; {p.thresholds.offlineAfterMs / 1000} s
          </span>
        </InfoRow>
      </dl>
    </DetailCard>
  );
}

interface DeviceInfoProps {
  /** System-generated MQTT identity (c4g-…). */
  controllerId: string;
  /** User-entered Controller ID (D3.1 asset ID), when registered. */
  assetId?: string | null;
  name: string;
  model: string;
  registeredAt: string | undefined;
}

/** Identity only. MQTT topics, SIM notes and any credential data are intentionally not shown. */
function DeviceInfoPanelImpl({ controllerId, assetId, name, model, registeredAt }: DeviceInfoProps) {
  return (
    <DetailCard title="Device Information" icon={Info}>
      <dl>
        {assetId && <InfoRow label="Controller ID"><span className="font-mono text-[13px] break-all">{assetId}</span></InfoRow>}
        <InfoRow label="MQTT identity"><span className="font-mono text-[13px] break-all">{controllerId}</span></InfoRow>
        <InfoRow label="Name">{name}</InfoRow>
        <InfoRow label="Model">{model || <NotReported label="—" />}</InfoRow>
        <InfoRow label="Registered">{registeredAt ? new Date(registeredAt).toLocaleString() : <NotReported label="—" />}</InfoRow>
      </dl>
    </DetailCard>
  );
}

export const DiagnosticsPanel = memo(DiagnosticsPanelImpl);
export const DeviceInfoPanel = memo(DeviceInfoPanelImpl);

/** Loading skeleton matching the detail layout. */
export function ControllerDetailSkeleton() {
  return (
    <div className="space-y-4" aria-busy="true" aria-label="Loading controller">
      <div className="h-36 rounded-xl border border-border/30 bg-card/50 animate-pulse" />
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {[0, 1, 2, 3].map((i) => <div key={i} className="h-44 rounded-xl border border-border/30 bg-card/50 animate-pulse" />)}
      </div>
      <div className="h-72 rounded-xl border border-border/30 bg-card/50 animate-pulse" />
    </div>
  );
}
