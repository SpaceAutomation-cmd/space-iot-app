'use client';

// Super Admin Overview tab of the Admin Panel: accounts, controllers, MongoDB storage, active alerts
// and recent sign-ins ("kisne, kab aur kahan se"). Mounted only for role === 'super_admin', and it
// sends GET /api/admin/super-overview only for that role (lib/superAdminOverview.ts).
import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle, Clock, Cpu, Database, Loader2, LogIn, MapPin, RefreshCw, Users, WifiOff,
} from 'lucide-react';
import {
  canViewSuperOverview, fetchSuperOverview, formatBytes, formatIst, formatLimitMb, orderedAlerts,
  SEVERITY_BADGE, STORAGE_BAR_CLASS, storageBarWidth, storageLevel,
  type OverviewAlert, type SuperOverview,
} from '@/lib/superAdminOverview';

interface Props {
  /** The signed-in user's role; anything but 'super_admin' renders nothing and fetches nothing. */
  role: string | null | undefined;
}

const card = 'rounded-xl border border-border/40 p-4 sm:p-5';
const th = 'px-3 py-2 text-left text-[10px] font-semibold uppercase tracking-widest text-muted-foreground whitespace-nowrap';
const td = 'px-3 py-2 align-top';

export function SuperAdminOverview({ role }: Props) {
  const allowed = canViewSuperOverview(role);
  const [data, setData] = useState<SuperOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!allowed) return;
    setLoading(true);
    setError(null);
    try {
      const overview = await fetchSuperOverview(role);
      setData(overview);
      setUpdatedAt(new Date().toISOString());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load the overview');
    } finally {
      setLoading(false);
    }
  }, [allowed, role]);

  useEffect(() => { void load(); }, [load]);

  if (!allowed) return null;

  const header = (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h2 className="text-base sm:text-lg font-semibold">Super Admin Overview</h2>
        <p className="text-xs text-muted-foreground" data-testid="sao-updated">
          Last updated: {updatedAt ? `${formatIst(updatedAt)} IST` : '—'}
        </p>
      </div>
      <button
        type="button" onClick={() => void load()} disabled={loading} data-testid="sao-refresh"
        className="inline-flex items-center gap-2 rounded-lg border border-border/60 px-3 py-1.5 text-sm hover:bg-secondary/40 disabled:opacity-50"
      >
        <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
        Refresh
      </button>
    </div>
  );

  if (!data) {
    return (
      <div className="space-y-4" data-testid="super-admin-overview">
        {header}
        {error ? (
          <div className="rounded-xl border border-red-500/30 bg-red-500/5 p-4 text-sm text-red-400" data-testid="sao-error">{error}</div>
        ) : (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
            <Loader2 className="h-5 w-5 animate-spin" /> Loading overview…
          </div>
        )}
      </div>
    );
  }

  const { accounts, controllers, mongoStorage: storage, scadaAlerts, recentLogins } = data;
  const level = storageLevel(storage.percentUsed);
  const alerts = orderedAlerts(scadaAlerts.all);

  return (
    <div className="space-y-6" data-testid="super-admin-overview">
      {header}
      {error && <div className="rounded-lg border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs text-red-400">{error}</div>}
      {data.warnings.length > 0 && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-400" data-testid="sao-warnings">
          Some sections are incomplete: {data.warnings.join(' · ')}
        </div>
      )}

      {/* KPI cards */}
      <div className="grid grid-cols-1 min-[420px]:grid-cols-2 lg:grid-cols-4 gap-3">
        <div className={card} data-testid="kpi-accounts">
          <div className="flex items-center justify-between mb-2">
            <p className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">Total Accounts</p>
            <Users className="h-4 w-4 text-muted-foreground" />
          </div>
          <p className="text-2xl font-bold tabular-nums">{accounts.total}</p>
          <p className="text-xs text-muted-foreground mt-1">
            <span className="text-emerald-400">{accounts.active} active</span> · <span className="text-red-400">{accounts.inactive} inactive</span>
          </p>
        </div>

        <div className={card} data-testid="kpi-controllers">
          <div className="flex items-center justify-between mb-2">
            <p className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">Controllers Registered</p>
            <Cpu className="h-4 w-4 text-muted-foreground" />
          </div>
          <p className="text-2xl font-bold tabular-nums">{controllers.totalRegistered}</p>
          <div className="flex flex-wrap gap-1.5 mt-1">
            <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[11px] text-emerald-400" data-testid="kpi-online">
              Online {controllers.totalOnline}
            </span>
            <span className="rounded-full border border-red-500/30 bg-red-500/10 px-2 py-0.5 text-[11px] text-red-400" data-testid="kpi-disconnected">
              Disconnected {controllers.totalDisconnected}
            </span>
          </div>
        </div>

        <div className={card} data-testid="kpi-storage" data-level={level}>
          <div className="flex items-center justify-between mb-2">
            <p className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">MongoDB Storage Used</p>
            <Database className="h-4 w-4 text-muted-foreground" />
          </div>
          <p className="text-2xl font-bold tabular-nums">{storage.available ? formatBytes(storage.totalUsedBytes) : '—'}</p>
          <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-secondary/40" role="progressbar"
               aria-valuemin={0} aria-valuemax={100} aria-valuenow={storage.percentUsed ?? undefined} aria-label="MongoDB storage used">
            <div className={`h-full ${STORAGE_BAR_CLASS[level]}`} style={{ width: storageBarWidth(storage.percentUsed) }} />
          </div>
          <p className="text-xs text-muted-foreground mt-1">
            {storage.percentUsed === null ? 'Storage stats unavailable' : `${storage.percentUsed}% of ${formatLimitMb(storage.limitMb)}`}
          </p>
        </div>

        <div className={card} data-testid="kpi-alerts">
          <div className="flex items-center justify-between mb-2">
            <p className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">Active SCADA Alerts</p>
            <AlertTriangle className="h-4 w-4 text-muted-foreground" />
          </div>
          <p className="text-2xl font-bold tabular-nums">{scadaAlerts.summary.totalActive}</p>
          <div className="flex flex-wrap gap-1.5 mt-1">
            <span className={`rounded-full border px-2 py-0.5 text-[11px] ${SEVERITY_BADGE.CRITICAL}`}>Critical {scadaAlerts.summary.critical}</span>
            <span className={`rounded-full border px-2 py-0.5 text-[11px] ${SEVERITY_BADGE.HIGH}`}>High {scadaAlerts.summary.high}</span>
          </div>
        </div>
      </div>

      {/* Active alerts */}
      <section className={card} data-testid="sao-alerts">
        <div className="flex items-center gap-2 mb-3">
          <AlertTriangle className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">Active SCADA Alerts</h3>
          <span className="text-xs text-muted-foreground">
            ({scadaAlerts.summary.critical} critical · {scadaAlerts.summary.high} high · {scadaAlerts.summary.medium} medium · {scadaAlerts.summary.low} low)
          </span>
        </div>
        {alerts.length === 0 ? (
          <p className="py-4 text-center text-sm text-muted-foreground">No active alerts</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr className="border-b border-border/40">
                <th className={th}>Source</th><th className={th}>Severity</th><th className={th}>Device / Site</th>
                <th className={th}>Alert</th><th className={th}>Time (IST)</th>
              </tr></thead>
              <tbody>
                {alerts.map((a: OverviewAlert, i: number) => (
                  <tr key={`${a.source}-${a.name}-${i}`} className="border-b border-border/20" data-testid="sao-alert-row" data-severity={a.severity}>
                    <td className={`${td} whitespace-nowrap text-muted-foreground`}>{a.source}</td>
                    <td className={td}><span className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${SEVERITY_BADGE[a.severity]}`}>{a.severity}</span></td>
                    <td className={`${td} font-medium`}>{a.name}</td>
                    <td className={td}>{a.message}<span className="ml-1 text-[10px] text-muted-foreground">{a.status}</span></td>
                    <td className={`${td} whitespace-nowrap tabular-nums text-muted-foreground`}>{formatIst(a.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Controllers */}
        <section className={card} data-testid="sao-controllers">
          <div className="flex items-center gap-2 mb-3">
            <Cpu className="h-4 w-4 text-muted-foreground" />
            <h3 className="text-sm font-semibold">Controllers Status</h3>
          </div>
          <div className="grid grid-cols-3 gap-2 mb-4">
            {([
              ['4G Controllers', controllers.fourG],
              ['IoT Devices', controllers.iot],
              ['Groundwater Sites', controllers.groundwater],
            ] as const).map(([label, c]) => (
              <div key={label} className="rounded-lg border border-border/40 p-3">
                <p className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">{label}</p>
                <p className="text-lg font-bold tabular-nums">{c.total}</p>
                <p className="text-[11px]"><span className="text-emerald-400">{c.online} on</span> · <span className="text-red-400">{c.offline} off</span></p>
              </div>
            ))}
          </div>
          <div className="flex items-center gap-2 mb-2">
            <WifiOff className="h-3.5 w-3.5 text-red-400" />
            <h4 className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">Disconnected</h4>
          </div>
          {controllers.fourG.disconnected.length + controllers.groundwater.offlineSites.length === 0 ? (
            <p className="py-2 text-sm text-muted-foreground">Everything is online</p>
          ) : (
            <ul className="divide-y divide-border/20 text-sm">
              {controllers.fourG.disconnected.map((d) => (
                <li key={`c-${d.id}`} className="flex flex-wrap items-center justify-between gap-2 py-1.5" data-testid="sao-disconnected">
                  <span><span className="font-medium">{d.name || d.deviceId}</span> <span className="text-xs text-muted-foreground">{d.deviceId} · 4G · {d.status}</span></span>
                  <span className="inline-flex items-center gap-1 text-xs text-muted-foreground tabular-nums"><Clock className="h-3 w-3" />{formatIst(d.lastSeen)}</span>
                </li>
              ))}
              {controllers.groundwater.offlineSites.map((s) => (
                <li key={`g-${s.siteId}`} className="flex flex-wrap items-center justify-between gap-2 py-1.5" data-testid="sao-disconnected">
                  <span><span className="font-medium">{s.name}</span> <span className="text-xs text-muted-foreground">{s.siteId} · Groundwater · {s.status}</span></span>
                  <span className="inline-flex items-center gap-1 text-xs text-muted-foreground tabular-nums"><Clock className="h-3 w-3" />{formatIst(s.lastSeen)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* Storage */}
        <section className={card} data-testid="sao-storage">
          <div className="flex items-center gap-2 mb-3">
            <Database className="h-4 w-4 text-muted-foreground" />
            <h3 className="text-sm font-semibold">MongoDB Storage</h3>
            {storage.dbName && <span className="text-xs text-muted-foreground">{storage.dbName}</span>}
          </div>
          <div className="h-3 w-full overflow-hidden rounded-full bg-secondary/40">
            <div className={`h-full ${STORAGE_BAR_CLASS[level]}`} style={{ width: storageBarWidth(storage.percentUsed) }} />
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {storage.available
              ? `${formatBytes(storage.totalUsedBytes)} (data ${formatBytes(storage.dataSizeBytes)} + index ${formatBytes(storage.indexSizeBytes)}) of ${formatLimitMb(storage.limitMb)} · on disk ${formatBytes(storage.totalOnDiskBytes)} · ${storage.collections} collections · ${storage.objects.toLocaleString('en-IN')} documents`
              : 'Database statistics are unavailable for this connection'}
          </p>
          {storage.topCollections.length > 0 && (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr className="border-b border-border/40">
                  <th className={th}>Collection</th><th className={`${th} text-right`}>Documents</th>
                  <th className={`${th} text-right`}>Data</th><th className={`${th} text-right`}>Index</th>
                </tr></thead>
                <tbody>
                  {storage.topCollections.map((c) => (
                    <tr key={c.name} className="border-b border-border/20" data-testid="sao-collection">
                      <td className={`${td} font-mono text-xs`}>{c.name}</td>
                      <td className={`${td} text-right tabular-nums`}>{c.count.toLocaleString('en-IN')}</td>
                      <td className={`${td} text-right tabular-nums`}>{formatBytes(c.sizeBytes)}</td>
                      <td className={`${td} text-right tabular-nums`}>{formatBytes(c.indexBytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      {/* Recent logins */}
      <section className={card} data-testid="sao-logins">
        <div className="flex items-center gap-2 mb-3">
          <LogIn className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">Recent Logins</h3>
          <span className="text-xs text-muted-foreground">Kisne, kab aur kahan se</span>
        </div>
        {recentLogins.length === 0 ? (
          <p className="py-4 text-center text-sm text-muted-foreground">No sign-ins recorded yet</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr className="border-b border-border/40">
                <th className={th}>User</th><th className={th}>Role</th><th className={th}>Login Time (IST)</th>
                <th className={th}>IP Address</th><th className={th}>Location</th><th className={th}>Device / Browser</th>
              </tr></thead>
              <tbody>
                {recentLogins.map((l, i) => (
                  <tr key={`${l.userId ?? l.email}-${l.timestamp ?? i}`} className="border-b border-border/20" data-testid="sao-login-row">
                    <td className={td}><div className="font-medium">{l.name || '—'}</div><div className="text-xs text-muted-foreground">{l.email}</div></td>
                    <td className={`${td} whitespace-nowrap text-xs`}>{l.role}</td>
                    <td className={`${td} whitespace-nowrap tabular-nums`}>{formatIst(l.timestamp)}</td>
                    <td className={`${td} font-mono text-xs`}>{l.ip || '—'}</td>
                    <td className={`${td} whitespace-nowrap`}>
                      {l.location ? <span className="inline-flex items-center gap-1"><MapPin className="h-3 w-3 text-muted-foreground" />{l.location}</span> : '—'}
                    </td>
                    <td className={`${td} text-xs`}>{l.userAgent || '—'}{l.method && <span className="ml-1 text-muted-foreground">({l.method})</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

export default SuperAdminOverview;
