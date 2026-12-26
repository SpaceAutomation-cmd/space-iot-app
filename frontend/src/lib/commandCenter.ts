/**
 * SpaceIoT Command Center (/dashboard): PURE model builders (no React, no store, no fetch).
 *
 * One summary per platform module (Groundwater, 4G Controllers, Valve Manifolds, Legacy Devices,
 * Network Devices, LoRaWAN / TTN), one cross-module "needs attention" list and one explainable
 * platform health. Rules (never broken):
 *  - real data only: every count comes from an API or live event the user is allowed to read. A value
 *    that is not known is `null` (rendered "—" / "Unavailable"), never 0;
 *  - a module the user has no permission for is not built at all (the caller passes nothing);
 *  - a module with nothing registered is `empty`, with a plain-language empty state, not "healthy";
 *  - health is a list of reasons, never an invented score.
 */
import type { ControllerView, GroundView, AssetHealth } from './assetOverview';
import { canConfigureAlarms } from './controllerAlarms';
import { canManageControllers } from './controllerRegistry';
import { canControlEquipment } from './equipmentControl';
import type { ActivityItem } from './dashboard';

export type ModuleKey = 'ground' | 'controllers' | 'manifolds' | 'legacy' | 'network' | 'lorawan';
/** ok = everything reporting; attention = some problem; critical = most / all down or a hard fault. */
export type ModuleState = 'ok' | 'attention' | 'critical' | 'empty' | 'loading' | 'error';
export type Tone = 'ok' | 'warning' | 'danger' | 'neutral' | 'info';

export interface Segment { key: AssetHealth; label: string; count: number }
/** `time` (ISO): shown as a relative time ("3 min ago") instead of `value`. */
export interface Fact { label: string; value: string; tone?: Tone; time?: string }

export interface ModuleSummary {
  key: ModuleKey;
  title: string;
  href: string;
  state: ModuleState;
  /** Assets reporting / registered (null = unavailable). */
  online: number | null;
  total: number | null;
  /** Plural noun for `total` ("sites", "controllers"). */
  unit: string;
  /** Status bar, in a fixed order; zero counts are kept so the legend is stable. */
  segments: Segment[];
  facts: Fact[];
  /** Empty / error / partial-data explanation shown on the card. */
  note: string | null;
  /** Problems counted into the platform alarm total (open alarms, faults). */
  alarms: number;
  /** Assets not reporting (stale, offline, never reported). */
  down: number;
}

const SEGMENT_LABELS: Record<AssetHealth, string> = { online: 'Live', alarm: 'Alarm / fault', stale: 'Delayed', offline: 'Offline', nodata: 'No data yet' };
const SEGMENT_ORDER: AssetHealth[] = ['online', 'alarm', 'stale', 'offline', 'nodata'];

export function segmentsOf(healths: AssetHealth[]): Segment[] {
  return SEGMENT_ORDER.map((key) => ({ key, label: SEGMENT_LABELS[key], count: healths.filter((h) => h === key).length }));
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

interface Base { loading: boolean; error: string | null }

/** loading before the first answer, error when nothing could be loaded; otherwise null (go on). */
function pending(key: ModuleKey, title: string, href: string, unit: string, b: Base, hasData: boolean): ModuleSummary | null {
  if (hasData) return null;
  if (!b.loading && !b.error) return null;
  return {
    key, title, href, unit, state: b.error ? 'error' : 'loading', online: null, total: null,
    segments: segmentsOf([]), facts: [], note: b.error, alarms: 0, down: 0,
  };
}

/** State from counts: critical when nothing that should report does; attention on any problem. */
function stateOf(total: number, online: number, problems: number, hardFault = false): ModuleState {
  if (total === 0) return 'empty';
  if (hardFault || online === 0) return 'critical';
  return problems > 0 ? 'attention' : 'ok';
}

// ─── Groundwater ─────────────────────────────────────────────────────────────

export interface BrokerInfo { configured: boolean; connected: boolean; state: string }

export function groundSummary(input: Base & { sites: GroundView[] | null; broker: BrokerInfo | null }): ModuleSummary {
  const head = ['ground', 'Groundwater Monitoring', '/scada/ground-monitoring', 'sites'] as const;
  const wait = pending(...head, input, input.sites !== null);
  if (wait) return wait;
  const sites = input.sites ?? [];
  const enabled = sites.filter((s) => s.enabled);
  const healths = enabled.map((s) => s.health);
  const online = healths.filter((h) => h === 'online' || h === 'alarm').length;
  const faults = enabled.filter((s) => s.fault && s.freshness === 'LIVE').length;
  const down = enabled.length - online;
  const brokerDown = !!input.broker && input.broker.configured && !input.broker.connected;
  const facts: Fact[] = [
    { label: 'Sensor faults', value: String(faults), tone: faults ? 'danger' : 'neutral' },
    { label: 'Not reporting', value: String(down), tone: down ? 'warning' : 'neutral' },
  ];
  if (sites.length !== enabled.length) facts.push({ label: 'Disabled', value: String(sites.length - enabled.length), tone: 'neutral' });
  if (input.broker) facts.push({ label: 'Broker', value: !input.broker.configured ? 'Not configured' : input.broker.connected ? 'Connected' : capital(input.broker.state || 'disconnected'), tone: brokerDown || !input.broker.configured ? 'danger' : 'ok' });
  return {
    key: 'ground', title: head[1], href: head[2], unit: 'sites',
    state: stateOf(enabled.length, online, down + faults, brokerDown),
    online, total: enabled.length, segments: segmentsOf(healths), facts,
    note: sites.length === 0 ? 'No groundwater sites are assigned to you yet.' : enabled.length === 0 ? 'All your sites are disabled.' : null,
    alarms: faults, down,
  };
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// ─── 4G controllers ──────────────────────────────────────────────────────────

export function controllerSummary(input: Base & {
  controllers: ControllerView[] | null;
  /** Open alarms not yet acknowledged, and how many of them are critical (null = alarms unavailable). */
  unackedAlarms: number | null;
  criticalAlarms: number | null;
  brokerConnected: boolean | null;
}): ModuleSummary {
  const head = ['controllers', '4G Controllers', '/scada/controllers', 'controllers'] as const;
  const wait = pending(...head, input, input.controllers !== null);
  if (wait) return wait;
  const list = input.controllers ?? [];
  const healths = list.map((c) => c.health);
  const online = list.filter((c) => c.link === 'live').length;
  const stale = list.filter((c) => c.link === 'stale').length;
  const offline = list.filter((c) => c.link === 'offline').length;
  const awaiting = list.filter((c) => c.link === 'provisioning').length;
  const reporting = list.length - awaiting;
  const facts: Fact[] = [
    { label: 'Unacknowledged alarms', value: input.unackedAlarms === null ? '—' : String(input.unackedAlarms), tone: input.criticalAlarms ? 'danger' : input.unackedAlarms ? 'warning' : 'neutral' },
    { label: 'Offline / delayed', value: `${offline} / ${stale}`, tone: offline ? 'danger' : stale ? 'warning' : 'neutral' },
  ];
  if (awaiting) facts.push({ label: 'Awaiting first telemetry', value: String(awaiting), tone: 'info' });
  if (input.brokerConnected !== null && list.length) facts.push({ label: 'Broker', value: input.brokerConnected ? 'Connected' : 'Disconnected', tone: input.brokerConnected ? 'ok' : 'danger' });
  const state = list.length === 0 ? 'empty'
    : input.brokerConnected === false || (reporting > 0 && online === 0) || (input.criticalAlarms ?? 0) > 0 ? 'critical'
      : offline + stale + (input.unackedAlarms ?? 0) > 0 ? 'attention' : 'ok';
  return {
    key: 'controllers', title: head[1], href: head[2], unit: 'controllers', state,
    online, total: list.length, segments: segmentsOf(healths), facts,
    note: list.length === 0 ? 'No 4G controllers are registered yet.' : null,
    alarms: input.unackedAlarms ?? 0, down: offline + stale + awaiting,
  };
}

// ─── Valve manifolds ─────────────────────────────────────────────────────────

export interface ManifoldInput { id: string; name: string; status: string; valvesOn: number | null; valvesTotal: number; alarms: number | null }

/** Fault or open alarms → alarm; Active → live; Offline → offline; anything else (Maintenance) → delayed. */
export function manifoldHealth(m: ManifoldInput): AssetHealth {
  if (m.status === 'Fault' || (m.alarms ?? 0) > 0) return 'alarm';
  return m.status === 'Active' ? 'online' : m.status === 'Offline' ? 'offline' : 'stale';
}

export function manifoldSummary(input: Base & { manifolds: ManifoldInput[] | null; capped: boolean }): ModuleSummary {
  const head = ['manifolds', 'Valve Manifolds', '/scada', 'manifolds'] as const;
  const wait = pending(...head, input, input.manifolds !== null);
  if (wait) return wait;
  const list = input.manifolds ?? [];
  const healths: AssetHealth[] = list.map(manifoldHealth);
  const active = list.filter((m) => m.status === 'Active').length;
  const faults = list.filter((m) => m.status === 'Fault').length;
  const alarmsKnown = list.every((m) => m.alarms !== null);
  const alarms = alarmsKnown ? list.reduce((n, m) => n + (m.alarms ?? 0), 0) : null;
  const valvesKnown = list.every((m) => m.valvesOn !== null);
  const valvesOn = valvesKnown ? list.reduce((n, m) => n + (m.valvesOn ?? 0), 0) : null;
  const valves = list.reduce((n, m) => n + (m.valvesTotal || 0), 0);
  const maintenance = list.filter((m) => m.status === 'Maintenance').length;
  const facts: Fact[] = [
    { label: 'Unacknowledged alarms', value: alarms === null ? '—' : String(alarms), tone: alarms ? 'warning' : 'neutral' },
    { label: 'Valves on', value: valvesOn === null ? '—' : `${valvesOn} / ${valves}`, tone: 'info' },
  ];
  if (faults) facts.push({ label: 'Fault', value: String(faults), tone: 'danger' });
  if (maintenance) facts.push({ label: 'Maintenance', value: String(maintenance), tone: 'neutral' });
  return {
    key: 'manifolds', title: head[1], href: head[2], unit: 'manifolds',
    state: list.length === 0 ? 'empty' : faults > 0 ? 'critical' : (alarms ?? 0) > 0 || active < list.length ? 'attention' : 'ok',
    online: active, total: list.length, segments: segmentsOf(healths), facts,
    note: list.length === 0 ? 'No valve manifolds are configured yet.' : input.capped ? `Showing the first ${list.length} manifolds.` : null,
    alarms: (alarms ?? 0) + faults, down: list.length - active - faults,
  };
}

// ─── Legacy devices (ESP32 / Wi-Fi, Device model) ────────────────────────────

export interface LegacyInput { status: string; lastSeen?: string | null }

export function legacySummary(input: Base & { devices: LegacyInput[] | null }): ModuleSummary {
  const head = ['legacy', 'Legacy Devices', '/devices', 'devices'] as const;
  const wait = pending(...head, input, input.devices !== null);
  if (wait) return wait;
  const list = input.devices ?? [];
  const healths: AssetHealth[] = list.map((d) => (d.status === 'online' ? 'online' : d.lastSeen ? 'offline' : 'nodata'));
  const online = healths.filter((h) => h === 'online').length;
  const lastSeen = latestIso(list.map((d) => d.lastSeen ?? null));
  const facts: Fact[] = [{ label: 'Offline', value: String(list.length - online), tone: list.length - online ? 'warning' : 'neutral' }];
  if (lastSeen) facts.push({ label: 'Last heard', value: '', time: lastSeen, tone: 'neutral' });
  return {
    key: 'legacy', title: head[1], href: head[2], unit: 'devices',
    state: stateOf(list.length, online, list.length - online),
    online, total: list.length, segments: segmentsOf(healths), facts,
    note: list.length === 0 ? 'No ESP32 / Wi-Fi devices are registered.' : null,
    alarms: 0, down: list.length - online,
  };
}

// ─── Network devices (Wi-Fi / GSM / Bluetooth registry) ─────────────────────

export interface NetworkInput { protocol: string; status: string }
export const PROTOCOL_LABELS: Record<string, string> = { wifi: 'Wi-Fi', gsm: 'GSM', bluetooth: 'Bluetooth', lorawan: 'LoRaWAN' };

/** `protocols`: the protocols the user's modules open (devices.wifi …); others are not counted. */
export function networkSummary(input: Base & { devices: NetworkInput[] | null; protocols: string[] }): ModuleSummary {
  const head = ['network', 'Network Devices', '/devices', 'devices'] as const;
  const wait = pending(...head, input, input.devices !== null);
  if (wait) return wait;
  const list = (input.devices ?? []).filter((d) => input.protocols.includes(d.protocol));
  const healths: AssetHealth[] = list.map((d) => (d.status === 'online' ? 'online' : d.status === 'error' ? 'alarm' : d.status === 'provisioning' ? 'nodata' : 'offline'));
  const online = healths.filter((h) => h === 'online').length;
  const errors = healths.filter((h) => h === 'alarm').length;
  const facts: Fact[] = input.protocols.map((p) => {
    const of = list.filter((d) => d.protocol === p);
    return { label: PROTOCOL_LABELS[p] ?? p, value: `${of.filter((d) => d.status === 'online').length} / ${of.length}`, tone: 'neutral' as Tone };
  });
  return {
    key: 'network', title: head[1], href: head[2], unit: 'devices',
    state: stateOf(list.length, online, list.length - online, false),
    online, total: list.length, segments: segmentsOf(healths), facts,
    note: list.length === 0 ? 'No network devices are registered.' : null,
    alarms: errors, down: list.length - online - errors,
  };
}

// ─── LoRaWAN / TTN ───────────────────────────────────────────────────────────

export interface TtnAppInput { applicationId: string; name: string; isActive: boolean; lastSync?: string | null }
export interface TtnStatsInput {
  totalDevices: number; onlineDevices: number; totalGateways: number; onlineGateways: number; recentUplinks: number;
}

/** Sums the per-application summaries; null when none could be read. */
export function sumTtnStats(list: Array<TtnStatsInput | null>): TtnStatsInput | null {
  const ok = list.filter((s): s is TtnStatsInput => !!s);
  if (!ok.length) return null;
  const add = (k: keyof TtnStatsInput) => ok.reduce((n, s) => n + (Number.isFinite(s[k]) ? s[k] : 0), 0);
  return { totalDevices: add('totalDevices'), onlineDevices: add('onlineDevices'), totalGateways: add('totalGateways'), onlineGateways: add('onlineGateways'), recentUplinks: add('recentUplinks') };
}

/** One GET …/stats summary → numbers, or null for anything malformed. */
export function parseTtnStats(body: unknown): TtnStatsInput | null {
  const s = body && typeof body === 'object' ? (body as { summary?: unknown }).summary : null;
  if (!s || typeof s !== 'object') return null;
  const r = s as Record<string, unknown>;
  const n = (k: string) => (typeof r[k] === 'number' && Number.isFinite(r[k]) && (r[k] as number) >= 0 ? (r[k] as number) : null);
  const v = { totalDevices: n('totalDevices'), onlineDevices: n('onlineDevices'), totalGateways: n('totalGateways'), onlineGateways: n('onlineGateways'), recentUplinks: n('recentUplinks') };
  return Object.values(v).every((x) => x !== null) ? (v as TtnStatsInput) : null;
}

export function lorawanSummary(input: Base & { apps: TtnAppInput[] | null; stats: TtnStatsInput | null; statsOf: number; capped: boolean }): ModuleSummary {
  const head = ['lorawan', 'LoRaWAN / TTN', '/ttn', 'end devices'] as const;
  const wait = pending(...head, input, input.apps !== null);
  if (wait) return wait;
  const apps = input.apps ?? [];
  const active = apps.filter((a) => a.isActive).length;
  const s = input.stats;
  const offline = s ? s.totalDevices - s.onlineDevices : 0;
  const healths: AssetHealth[] = s ? [...Array(s.onlineDevices).fill('online'), ...Array(Math.max(0, offline)).fill('offline')] : [];
  const facts: Fact[] = [
    { label: 'Applications', value: `${active} active / ${apps.length}`, tone: 'neutral' },
    { label: 'Gateways online', value: s ? `${s.onlineGateways} / ${s.totalGateways}` : '—', tone: s && s.totalGateways > s.onlineGateways ? 'warning' : 'neutral' },
    { label: 'Uplinks (1 h)', value: s ? String(s.recentUplinks) : '—', tone: 'info' },
  ];
  const state: ModuleState = apps.length === 0 ? 'empty'
    : !s ? 'attention'
      : s.totalDevices === 0 ? 'ok'
        : s.onlineDevices === 0 ? 'critical' : offline > 0 || s.onlineGateways < s.totalGateways ? 'attention' : 'ok';
  return {
    key: 'lorawan', title: head[1], href: head[2], unit: 'end devices', state,
    online: s ? s.onlineDevices : null, total: s ? s.totalDevices : null,
    segments: segmentsOf(healths), facts,
    note: apps.length === 0 ? 'No TTN applications are connected.'
      : !s ? 'Device statistics could not be loaded.'
        : input.capped ? `Statistics of the first ${input.statsOf} of ${active} active applications.` : null,
    alarms: 0, down: Math.max(0, offline),
  };
}

// ─── Platform roll-up ────────────────────────────────────────────────────────

export interface PlatformTotals {
  /** Reporting / registered over the modules whose counts are known (null when none are). */
  online: number | null;
  total: number | null;
  alarms: number | null;
  down: number | null;
}

export function platformTotals(modules: ModuleSummary[]): PlatformTotals {
  const known = modules.filter((m) => m.total !== null && m.state !== 'loading' && m.state !== 'error');
  if (!known.length) return { online: null, total: null, alarms: null, down: null };
  return {
    online: known.reduce((n, m) => n + (m.online ?? 0), 0),
    total: known.reduce((n, m) => n + (m.total ?? 0), 0),
    alarms: known.reduce((n, m) => n + m.alarms, 0),
    down: known.reduce((n, m) => n + m.down, 0),
  };
}

export type ServiceState = 'up' | 'down' | 'degraded' | 'unknown';
export interface ServiceStatus { key: string; label: string; state: ServiceState; detail: string }

export type PlatformLevel = 'healthy' | 'degraded' | 'critical' | 'unknown' | 'loading';
export interface PlatformHealth { level: PlatformLevel; label: string; reasons: string[] }

/** Worst condition wins; every condition is listed (module by module, then services). */
export function assessPlatform(modules: ModuleSummary[], services: ServiceStatus[]): PlatformHealth {
  const reasons: string[] = [];
  let level: PlatformLevel = 'healthy';
  const raise = (l: 'degraded' | 'critical') => { if (l === 'critical' || level === 'healthy') level = l; };
  for (const s of services) {
    if (s.state === 'down') { raise('critical'); reasons.push(`${s.label}: ${s.detail}`); }
    else if (s.state === 'degraded') { raise('degraded'); reasons.push(`${s.label}: ${s.detail}`); }
  }
  for (const m of modules) {
    if (m.state === 'critical') { raise('critical'); reasons.push(`${m.title}: ${problemText(m)}`); }
    else if (m.state === 'attention') { raise('degraded'); reasons.push(`${m.title}: ${problemText(m)}`); }
    else if (m.state === 'error') { raise('degraded'); reasons.push(`${m.title}: data could not be loaded`); }
  }
  const settled = modules.filter((m) => m.state !== 'loading');
  if (!settled.length && modules.length) return { level: 'loading', label: 'Checking…', reasons: ['Loading the platform status'] };
  if (level === 'healthy' && settled.every((m) => m.state === 'empty') && !services.some((s) => s.state === 'up')) {
    return { level: 'unknown', label: modules.length ? 'Nothing to monitor yet' : 'No modules enabled', reasons: [modules.length ? 'No assets are registered in your modules yet' : 'Your account has no monitoring modules'] };
  }
  if (level === 'healthy') reasons.push('Every monitored asset is reporting');
  return { level, label: level === 'healthy' ? 'All systems normal' : level === 'degraded' ? 'Needs attention' : 'Critical', reasons };
}

function problemText(m: ModuleSummary): string {
  if (m.total === null) return m.note ?? 'status unknown';
  const parts: string[] = [];
  if (m.alarms) parts.push(plural(m.alarms, 'alarm'));
  if (m.down) parts.push(`${m.down} of ${m.total} ${m.unit} not reporting`);
  if (!parts.length && m.online === 0 && m.total) parts.push(`none of ${m.total} ${m.unit} reporting`);
  if (!parts.length) parts.push(m.note ?? m.facts.find((f) => f.tone === 'danger' || f.tone === 'warning')?.label ?? 'check the module');
  return parts.join(', ');
}

/** Broker / live-link chips (null inputs = not applicable for this user, chip omitted). */
export function serviceStatuses(input: {
  controllerBroker: boolean | null;
  groundBroker: BrokerInfo | null;
  liveLink: boolean | null;
}): ServiceStatus[] {
  const out: ServiceStatus[] = [];
  if (input.controllerBroker !== null) out.push({ key: 'ctrl-broker', label: 'Controller MQTT broker', state: input.controllerBroker ? 'up' : 'down', detail: input.controllerBroker ? 'Connected' : 'Backend not connected' });
  if (input.groundBroker) {
    const b = input.groundBroker;
    out.push({
      key: 'ground-broker', label: 'Groundwater broker',
      state: !b.configured ? 'down' : b.connected ? 'up' : b.state === 'connecting' || b.state === 'reconnecting' ? 'degraded' : 'down',
      detail: !b.configured ? 'Not configured' : b.connected ? 'Connected' : capital(b.state || 'disconnected'),
    });
  }
  if (input.liveLink !== null) out.push({ key: 'live', label: 'Live updates', state: input.liveLink ? 'up' : 'degraded', detail: input.liveLink ? 'Streaming' : 'Reconnecting' });
  return out;
}

// ─── Needs attention ─────────────────────────────────────────────────────────

export interface AttentionItem {
  key: string;
  severity: 'critical' | 'warning';
  module: string;
  title: string;
  detail: string | null;
  href: string;
  at: string | null;
}

const ctrlHref = (id: string) => `/scada/controllers/${encodeURIComponent(id)}`;

/**
 * Cross-module list of what needs action now, critical first, then most recent. Bounded per module
 * so one large fleet cannot hide the others; the rest is summed in `more`.
 */
export function attentionItems(input: {
  controllers?: ControllerView[] | null;
  unackedAlarms?: number | null;
  criticalAlarms?: number | null;
  grounds?: GroundView[] | null;
  manifolds?: ManifoldInput[] | null;
  modules: ModuleSummary[];
  services: ServiceStatus[];
}, perModule = 4): { items: AttentionItem[]; more: number } {
  const items: AttentionItem[] = [];
  let more = 0;
  const take = (list: AttentionItem[]) => { items.push(...list.slice(0, perModule)); more += Math.max(0, list.length - perModule); };

  for (const s of input.services) {
    if (s.state === 'down') items.push({ key: `svc:${s.key}`, severity: 'critical', module: 'Platform', title: `${s.label} ${s.detail.toLowerCase()}`, detail: 'Live data from this source has stopped.', href: s.key === 'ground-broker' ? '/scada/ground-monitoring' : '/scada/controllers', at: null });
  }
  if (input.unackedAlarms) {
    items.push({
      key: 'ctrl-alarms', severity: input.criticalAlarms ? 'critical' : 'warning', module: '4G Controllers',
      title: `${plural(input.unackedAlarms, 'unacknowledged controller alarm')}`,
      detail: input.criticalAlarms ? `${input.criticalAlarms} critical` : null, href: '#dash-controller-alarms', at: null,
    });
  }
  take((input.controllers ?? []).filter((c) => c.link === 'offline' || c.link === 'stale')
    .sort((a, b) => (a.link === b.link ? (b.ageMs ?? 0) - (a.ageMs ?? 0) : a.link === 'offline' ? -1 : 1))
    .map((c) => ({
      key: `ctrl:${c.id}`, severity: c.link === 'offline' ? 'critical' as const : 'warning' as const, module: '4G Controllers',
      title: `${c.name} ${c.link === 'offline' ? 'offline' : 'telemetry delayed'}`, detail: c.assetId, href: ctrlHref(c.id), at: c.lastTelemetryAt,
    })));
  take((input.grounds ?? []).filter((g) => g.enabled && (g.fault || g.freshness === 'OFFLINE'))
    .map((g) => ({
      key: `ground:${g.key}`, severity: g.fault && g.freshness === 'LIVE' ? 'critical' as const : 'warning' as const, module: 'Groundwater',
      title: g.fault && g.freshness === 'LIVE' ? `${g.name}: sensor fault` : `${g.name} not reporting`,
      detail: g.fault && g.freshness === 'LIVE' ? [g.reading?.level_status, g.reading?.temperature_status].filter((s) => s && !/^(ok|valid|normal|good)$/i.test(String(s))).join(', ') || null : g.siteId,
      href: '/scada/ground-monitoring', at: g.telemetryAt,
    })));
  take((input.manifolds ?? []).filter((m) => m.status === 'Fault' || (m.alarms ?? 0) > 0)
    .map((m) => ({
      key: `manifold:${m.id}`, severity: m.status === 'Fault' ? 'critical' as const : 'warning' as const, module: 'Valve Manifolds',
      title: m.status === 'Fault' ? `${m.name} in fault` : `${m.name}: ${plural(m.alarms ?? 0, 'unacknowledged alarm')}`,
      detail: null, href: `/manifolds/${encodeURIComponent(m.id)}`, at: null,
    })));
  // Fleet-level problems of modules without per-asset detail here.
  for (const m of input.modules) {
    if ((m.key === 'legacy' || m.key === 'network' || m.key === 'lorawan') && (m.state === 'attention' || m.state === 'critical') && m.total) {
      items.push({ key: `mod:${m.key}`, severity: m.state === 'critical' ? 'critical' : 'warning', module: m.title, title: problemText(m), detail: null, href: m.href, at: null });
    }
    if (m.state === 'error') items.push({ key: `err:${m.key}`, severity: 'warning', module: m.title, title: 'Data could not be loaded', detail: m.note, href: m.href, at: null });
  }
  const rank = (i: AttentionItem) => (i.severity === 'critical' ? 0 : 1);
  items.sort((a, b) => rank(a) - rank(b) || (b.at ? Date.parse(b.at) : 0) - (a.at ? Date.parse(a.at) : 0));
  return { items, more };
}

// ─── Groundwater activity (live transitions → activity items) ───────────────

export interface GroundTransition { key: string; siteKey: string; name: string; kind: 'online' | 'offline' | 'fault' | 'fault_cleared'; at: string }

/**
 * Compares the previous and current health of each site. Only real changes are events; the first
 * observation of a site sets the baseline and is never an event (no flood on page load).
 */
export function groundTransitions(prev: Map<string, AssetHealth>, views: GroundView[], at: string): { events: GroundTransition[]; next: Map<string, AssetHealth> } {
  const next = new Map<string, AssetHealth>();
  const events: GroundTransition[] = [];
  for (const v of views) {
    next.set(v.key, v.health);
    const was = prev.get(v.key);
    if (was === undefined || was === v.health) continue;
    const kind: GroundTransition['kind'] | null =
      v.health === 'alarm' ? 'fault'
        : was === 'alarm' && v.health === 'online' ? 'fault_cleared'
          : v.health === 'online' ? 'online'
            : v.health === 'offline' && (was === 'online' || was === 'stale') ? 'offline' : null;
    if (kind) events.push({ key: `ground:${v.key}:${kind}:${at}`, siteKey: v.key, name: v.name, kind, at });
  }
  return { events, next };
}

function latestIso(list: Array<string | null>): string | null {
  const t = list.map((x) => (x ? Date.parse(x) : NaN)).filter((x) => Number.isFinite(x));
  return t.length ? new Date(Math.max(...t)).toISOString() : null;
}

const GROUND_EVENT: Record<GroundTransition['kind'], { title: string; severity: ActivityItem['severity'] }> = {
  online: { title: 'Groundwater site reporting', severity: 'success' },
  offline: { title: 'Groundwater site stopped reporting', severity: 'warning' },
  fault: { title: 'Groundwater sensor fault', severity: 'critical' },
  fault_cleared: { title: 'Groundwater sensor fault cleared', severity: 'success' },
};

/** A live Groundwater transition as an activity feed entry. */
export function groundActivity(t: GroundTransition): ActivityItem {
  const meta = GROUND_EVENT[t.kind];
  return {
    key: t.key, kind: `ground_${t.kind}`, severity: meta.severity, deviceId: `ground:${t.siteKey}`, at: t.at,
    title: meta.title, detail: null, source: 'live', subject: t.name, href: '/scada/ground-monitoring',
  };
}

// ─── Online vs offline breakdown (donut) ─────────────────────────────────────

export interface BreakdownSlice { key: AssetHealth; label: string; count: number }
export interface StatusBreakdown {
  /** Fixed order (live, alarm, delayed, offline, no data); zero slices kept for a stable legend. */
  slices: BreakdownSlice[];
  total: number;
  /** Modules counted (those with real counts: not loading, not failed, not empty). */
  modules: Array<{ key: ModuleKey; title: string; online: number; total: number }>;
}

/** Every module's status segments summed. Loading / failed modules are left out, never guessed. */
export function statusBreakdown(modules: ModuleSummary[]): StatusBreakdown {
  const counts = new Map<AssetHealth, number>(SEGMENT_ORDER.map((k) => [k, 0]));
  const used: StatusBreakdown['modules'] = [];
  for (const m of modules) {
    if (m.online === null || m.total === null || m.state === 'loading' || m.state === 'error' || m.total === 0) continue;
    for (const seg of m.segments) counts.set(seg.key, (counts.get(seg.key) ?? 0) + seg.count);
    used.push({ key: m.key, title: m.title, online: m.online, total: m.total });
  }
  const slices = SEGMENT_ORDER.map((key) => ({ key, label: SEGMENT_LABELS[key], count: counts.get(key) ?? 0 }));
  return { slices, total: slices.reduce((n, x) => n + x.count, 0), modules: used };
}

// ─── Device activity trend (sampled live; there is no fleet history API) ─────

export interface TrendSample { t: number; online: number; down: number; alarms: number }
export const TREND_BUCKET_MS = 60_000;
export const TREND_SERIES = [
  { key: 'online', label: 'Online', color: '#10b981' },
  { key: 'down', label: 'Not reporting', color: '#f59e0b' },
  { key: 'alarms', label: 'Alarms & faults', color: '#ef4444' },
] as const;
export const TREND_MAX_AGE_MS = 6 * 60 * 60_000;

/**
 * One point per minute: a sample in the same minute as the last point replaces it (latest value of
 * that minute), a new minute appends. Points older than TREND_MAX_AGE_MS are dropped. Returns the SAME
 * array when nothing changed, so a React state update with it is a no-op (no extra render).
 */
export function appendTrendSample(list: TrendSample[], s: TrendSample, maxAgeMs = TREND_MAX_AGE_MS): TrendSample[] {
  const last = list[list.length - 1];
  const sameBucket = last && Math.floor(last.t / TREND_BUCKET_MS) === Math.floor(s.t / TREND_BUCKET_MS);
  if (sameBucket && last.online === s.online && last.down === s.down && last.alarms === s.alarms) return list;
  if (last && s.t < last.t) return list;   // clock went backwards: keep the series monotonic
  const kept = (sameBucket ? list.slice(0, -1) : list).filter((p) => s.t - p.t <= maxAgeMs);
  return [...kept, s];
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 1e7;

/** Stored / foreign data → valid samples only (sorted, deduplicated per minute, bounded in age). */
export function parseTrend(raw: unknown, now: number, maxAgeMs = TREND_MAX_AGE_MS): TrendSample[] {
  if (!Array.isArray(raw)) return [];
  let out: TrendSample[] = [];
  const ok = raw.filter((p): p is TrendSample => !!p && typeof p === 'object'
    && typeof (p as TrendSample).t === 'number' && Number.isFinite((p as TrendSample).t) && (p as TrendSample).t <= now
    && isCount((p as TrendSample).online) && isCount((p as TrendSample).down) && isCount((p as TrendSample).alarms))
    .map((p) => ({ t: p.t, online: p.online, down: p.down, alarms: p.alarms }))
    .sort((a, b) => a.t - b.t);
  for (const p of ok) out = appendTrendSample(out, p, Number.POSITIVE_INFINITY);
  out = out.filter((p) => now - p.t <= maxAgeMs);
  return out;
}

/** What a series measures: a scope or module change starts a new series instead of mixing them. */
export const trendSeriesKey = (scopeKey: string, modules: ModuleSummary[]) => `${scopeKey}|${modules.map((m) => m.key).join(',')}`;

// ─── Live monitoring table ───────────────────────────────────────────────────

export interface LiveRow {
  key: string;
  kind: 'controller' | 'ground' | 'manifold';
  kindLabel: string;
  name: string;
  /** Where it is (hierarchy path / site id), or null. */
  context: string | null;
  health: AssetHealth;
  status: string;
  /** Last report (ISO) or null (never reported / not reported by this source). */
  lastAt: string | null;
  /** One key reading: water level, open alarms, valves on. null = nothing to show. */
  metric: string | null;
  href: string;
}

export const HEALTH_STATUS: Record<AssetHealth, string> = { online: 'Live', alarm: 'Alarm', stale: 'Delayed', offline: 'Offline', nodata: 'No data' };
const ROW_RANK: Record<AssetHealth, number> = { alarm: 0, offline: 1, stale: 2, nodata: 3, online: 4 };

/** Assets that need eyes first (alarm, offline, delayed), then the most recently heard. Bounded. */
export function liveRows(input: { controllers?: ControllerView[] | null; grounds?: GroundView[] | null; manifolds?: ManifoldInput[] | null }, limit = 8): { rows: LiveRow[]; total: number } {
  const rows: LiveRow[] = [];
  for (const c of input.controllers ?? []) {
    rows.push({
      key: `ctrl:${c.id}`, kind: 'controller', kindLabel: '4G Controller', name: c.name,
      context: [c.projectLabel, c.plantLabel, c.siteLabel].filter(Boolean).join(' › ') || c.assetId,
      health: c.health, status: c.link === 'provisioning' ? 'Awaiting telemetry' : HEALTH_STATUS[c.health], lastAt: c.lastTelemetryAt,
      metric: c.activeAlarms ? plural(c.activeAlarms, 'alarm') : null, href: `/scada/controllers/${encodeURIComponent(c.id)}`,
    });
  }
  for (const g of input.grounds ?? []) {
    if (!g.enabled) continue;
    const level = g.reading?.water_level_bgl_m;
    rows.push({
      key: `ground:${g.key}`, kind: 'ground', kindLabel: 'Groundwater', name: g.name, context: g.siteId,
      health: g.health, status: g.fault && g.freshness === 'LIVE' ? 'Sensor fault' : HEALTH_STATUS[g.health], lastAt: g.telemetryAt,
      metric: typeof level === 'number' ? `${level.toFixed(2)} m bgl` : null, href: '/scada/ground-monitoring',
    });
  }
  for (const m of input.manifolds ?? []) {
    const health = manifoldHealth(m);
    rows.push({
      key: `manifold:${m.id}`, kind: 'manifold', kindLabel: 'Valve manifold', name: m.name, context: null,
      health, status: m.status === 'Fault' ? 'Fault' : m.status === 'Maintenance' ? 'Maintenance' : HEALTH_STATUS[health], lastAt: null,
      metric: m.valvesOn === null ? null : `${m.valvesOn} / ${m.valvesTotal} valves on`, href: `/manifolds/${encodeURIComponent(m.id)}`,
    });
  }
  const time = (r: LiveRow) => (r.lastAt ? Date.parse(r.lastAt) || 0 : 0);
  rows.sort((a, b) => ROW_RANK[a.health] - ROW_RANK[b.health] || time(b) - time(a) || a.name.localeCompare(b.name));
  return { rows: rows.slice(0, Math.max(0, limit)), total: rows.length };
}

// ─── Quick actions ───────────────────────────────────────────────────────────

export type QuickActionKey = 'add_device' | 'register_controller' | 'alert_rule' | 'report' | 'remote_control' | 'valve_control';
export interface QuickAction {
  key: QuickActionKey;
  label: string;
  desc: string;
  /** Navigation target. Actions with a picker open a dialog first and navigate from there. */
  href: string;
  /** 'controller' = choose a controller in a confirmation dialog before opening it. */
  picker: 'controller' | null;
  /** Shown in the confirmation dialog: what the user is about to do. */
  confirm: string | null;
}

/**
 * Shortcuts into the existing flows, each shown only to users who may finish it (the backend checks
 * again: page / module guards, CONTROLLER_CONTROL_ROLES, ALARM_CONFIG_ROLES, equipment roles). None
 * of them changes anything from the dashboard itself: the target page's own dialog / confirmation
 * performs the action.
 */
export function quickActions(a: {
  role: string | null | undefined;
  hasPage: (page: string) => boolean;
  hasModule: (key: string) => boolean;
  canControllers: boolean;
  canDeviceModule: boolean;
}): QuickAction[] {
  const out: QuickAction[] = [];
  if (a.hasPage('devices') && a.canDeviceModule) {
    out.push({ key: 'add_device', label: 'Add Device', desc: 'Register a Wi-Fi, GSM, LoRaWAN, Bluetooth or ESP32 device', href: '/devices', picker: null, confirm: null });
  }
  if (a.canControllers && canManageControllers(a.role)) {
    out.push({ key: 'register_controller', label: 'Register Controller', desc: 'Add a 4G I/O controller and issue its credentials', href: '/scada/controllers', picker: null, confirm: null });
  }
  if (a.canControllers && canConfigureAlarms(a.role)) {
    out.push({
      key: 'alert_rule', label: 'Alert Rule', desc: 'AI limits and DI alarm rules on a controller', href: '/scada/controllers', picker: 'controller',
      confirm: 'Opens the controller. Alarm rules are edited per channel (Channels → Configure) and saved only when you confirm there.',
    });
  }
  const reportModules = ['reports.controllers', 'reports.ground_monitoring', 'reports.pump', 'reports.electrical', 'reports.oms', 'reports.rssi'];
  if (a.hasPage('reports') && reportModules.some((k) => a.hasModule(k))) {
    out.push({ key: 'report', label: 'Report', desc: 'Telemetry, alarm and health exports', href: '/reports', picker: null, confirm: null });
  }
  if (a.canControllers && canManageControllers(a.role)) {
    out.push({
      key: 'remote_control', label: 'Remote Control', desc: 'Operate a 4G controller\'s outputs', href: '/scada/controllers', picker: 'controller',
      confirm: 'Outputs act on real equipment. Every command asks for confirmation again on the controller page and is tracked until the controller acknowledges it.',
    });
  } else if (a.hasPage('scada') && canControlEquipment(a.role)) {
    out.push({
      key: 'valve_control', label: 'Remote Control', desc: 'Valve manifold control (SCADA)', href: '/scada', picker: null,
      confirm: 'Valves act on real equipment. Every valve command asks for confirmation on the SCADA page.',
    });
  }
  return out;
}

export interface ControllerTarget { id: string; name: string; context: string | null; health: AssetHealth; eligible: boolean; reason: string | null; href: string }

/**
 * Controllers offered by a picker. For remote control only a reporting controller (live, or alarm)
 * is selectable: a command to an offline controller would only expire. Alarm rules can be edited on
 * any controller. Sorted: selectable first, then by name.
 */
export function controllerTargets(controllers: ControllerView[], purpose: 'remote_control' | 'alert_rule'): ControllerTarget[] {
  return controllers.map((c) => {
    const reporting = c.link === 'live';
    const eligible = purpose === 'alert_rule' || reporting;
    return {
      id: c.id, name: c.name, context: [c.projectLabel, c.plantLabel, c.siteLabel].filter(Boolean).join(' › ') || c.assetId,
      health: c.health, eligible,
      reason: eligible ? null : c.link === 'provisioning' ? 'Has not reported yet' : 'Not reporting: commands would expire',
      href: `/scada/controllers/${encodeURIComponent(c.id)}`,
    };
  }).sort((a, b) => Number(b.eligible) - Number(a.eligible) || a.name.localeCompare(b.name));
}
