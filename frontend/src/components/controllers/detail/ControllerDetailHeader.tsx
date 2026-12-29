'use client';

import { Cpu, Eye } from 'lucide-react';
import type { ControllerLinkState } from '@/lib/controllerStatus';
import { formatAge } from '@/lib/controllerStatus';
import { ControllerLinkBadge, NotReported } from '../ControllerLinkBadge';

interface Props {
  name: string;
  /** System-generated MQTT identity (c4g-…). */
  controllerId: string;
  /** User-entered Controller ID (D3.1 asset ID), when registered. */
  assetId?: string | null;
  model: string;
  link: ControllerLinkState;
  ageMs: number | null;
  lastTelemetryAt: string | null;
  uptime: string | null;
  firmware: string | null;
  signal: string | null;
  /** Registered IMEI (declared at registration). */
  imei?: string | null;
  /** Network operator reported by the modem (AT+COPS). */
  operator?: string | null;
  /** Formatted modem supply voltage reported by the modem (AT+CBC). */
  supply?: string | null;
  /** True when the viewer may operate outputs (role) — changes the header chip only. */
  canControl?: boolean;
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] uppercase tracking-wider text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 text-sm font-medium break-words">{children}</dd>
    </div>
  );
}

/** Controller identity + headline status. The controller ID is never truncated. */
export function ControllerDetailHeader({
  name, controllerId, assetId, model, link, ageMs, lastTelemetryAt, uptime, firmware, signal, imei, operator, supply, canControl,
}: Props) {
  return (
    <section className="surface-card rounded-xl border border-border/50 bg-card/60 backdrop-blur-sm p-4 sm:p-5" aria-label="Controller summary">
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
        <div className="flex items-start gap-3 min-w-0">
          <div className="relative shrink-0">
            <div className="absolute inset-0 bg-gradient-to-br from-brand-500 to-cyan-500 rounded-xl blur-lg opacity-30" />
            <div className="relative p-2.5 bg-gradient-to-br from-brand-500/10 to-cyan-500/10 rounded-xl border border-brand-500/20">
              <Cpu className="h-6 w-6 text-brand-600 dark:text-brand-400" aria-hidden="true" />
            </div>
          </div>
          <div className="min-w-0">
            <h1 className="text-xl sm:text-2xl font-bold text-foreground break-words">{name}</h1>
            {assetId && (
              <p className="mt-0.5 font-mono text-xs sm:text-[13px] text-foreground break-all">
                <span className="sr-only">Controller ID: </span>{assetId}
              </p>
            )}
            <p className="mt-0.5 text-xs sm:text-[13px] text-muted-foreground break-all">
              <span className="font-sans">MQTT identity: </span><span className="font-mono">{controllerId}</span>
            </p>
            <p className="mt-1 text-xs text-muted-foreground">{model}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 sm:justify-end shrink-0">
          <ControllerLinkBadge state={link} />
          {!canControl && (
            <span className="inline-flex items-center gap-1 rounded-full border border-border/50 px-2.5 py-1 text-[11px] font-semibold text-muted-foreground">
              <Eye className="w-3 h-3" aria-hidden="true" /> Monitoring only
            </span>
          )}
        </div>
      </div>

      <dl className="mt-4 grid grid-cols-2 lg:grid-cols-4 gap-x-6 gap-y-3 border-t border-border/30 pt-4">
        <Fact label="Last telemetry">
          <span title={lastTelemetryAt ? new Date(lastTelemetryAt).toLocaleString() : undefined} className="tabular-nums">
            {ageMs === null ? <NotReported label="Never" /> : formatAge(ageMs)}
          </span>
        </Fact>
        <Fact label="Uptime (as of last report)">
          <span className="tabular-nums">{uptime ?? <NotReported label="—" />}</span>
        </Fact>
        <Fact label="Firmware">{firmware ? <span className="font-mono">{firmware}</span> : <NotReported />}</Fact>
        <Fact label="Signal">{signal ?? <NotReported />}</Fact>
        <Fact label="IMEI">{imei ? <span className="font-mono tabular-nums">{imei}</span> : <NotReported label="Not registered" />}</Fact>
        <Fact label="Operator">{operator ?? <NotReported />}</Fact>
        <Fact label="Supply voltage">{supply ? <span className="tabular-nums" title="Modem supply voltage (AT+CBC)">{supply}</span> : <NotReported />}</Fact>
      </dl>
    </section>
  );
}
