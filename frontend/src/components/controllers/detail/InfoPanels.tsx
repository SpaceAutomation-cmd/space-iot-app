'use client';

import { memo } from 'react';
import { Info, Stethoscope } from 'lucide-react';
import type { ControllerLinkState, ControllerThresholds } from '@/lib/controllerStatus';
import { formatAge } from '@/lib/controllerStatus';
import type { ControllerPresence } from '@/lib/controllerPresence';
import { formatAuthFailureReason, formatDisconnectReason } from '@/lib/controllerPresence';
import { ControllerLinkBadge, NotReported } from '../ControllerLinkBadge';
import { ControllerPresenceBadge } from '../ControllerPresenceBadge';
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
  presence: ControllerPresence;
}

/** MQTT connection rows (D3.3). Separate from the telemetry link rows; never inferred from telemetry. */
function PresenceRows({ p }: { p: ControllerPresence }) {
  if (!p.supported) {
    return (
      <InfoRow label="MQTT connection">
        <span className="inline-flex flex-wrap items-center gap-2">
          <ControllerPresenceBadge presence={p} />
          <span className="text-muted-foreground text-xs">Not available in this broker mode</span>
        </span>
      </InfoRow>
    );
  }
  const disconnectReason = formatDisconnectReason(p.lastDisconnectReason);
  const authReason = formatAuthFailureReason(p.lastAuthFailureReason);
  return (
    <>
      <InfoRow label="MQTT connection"><ControllerPresenceBadge presence={p} /></InfoRow>
      {p.state === 'connected'
        ? <InfoRow label="Connected since">{abs(p.connectedSince) ?? <NotReported label="—" />}</InfoRow>
        : <InfoRow label="Last connected">{abs(p.lastConnectedAt) ?? <NotReported label="Never" />}</InfoRow>}
      <InfoRow label="Last disconnect">
        {p.lastDisconnectedAt
          ? <span>{abs(p.lastDisconnectedAt)}{disconnectReason && <span className="block text-xs text-muted-foreground">{disconnectReason}</span>}</span>
          : <span className="text-muted-foreground">None recorded</span>}
      </InfoRow>
      <InfoRow label="Connections (last hour)">
        <span className="tabular-nums">{p.connectsLastHour}</span>
        {p.flapping && <span className="ml-2 text-xs text-amber-700 dark:text-amber-400">Reconnecting repeatedly</span>}
      </InfoRow>
      <InfoRow label="Duplicate-session takeovers">
        <span className="tabular-nums">{p.takeoverCount}</span>
        {p.takeoverCount > 0 && <span className="block text-xs text-muted-foreground">Another client logged in with this identity. Check for cloned credentials.</span>}
      </InfoRow>
      <InfoRow label="Last login failure">
        {p.lastAuthFailureAt
          ? <span>{abs(p.lastAuthFailureAt)}{authReason && <span className="block text-xs text-muted-foreground">{authReason} · {p.authFailuresLastHour} in the last hour</span>}</span>
          : <span className="text-muted-foreground">None recorded</span>}
      </InfoRow>
    </>
  );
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
        <PresenceRows p={p.presence} />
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
