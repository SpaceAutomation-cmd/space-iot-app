/**
 * Live asset overview shared by the Live SLD / Process Mimic (/sld) and the GIS Command Area Map
 * (/command-area-map). PURE helpers: no React, no store, no fetch.
 *
 * Rules (never broken):
 *  - nothing is invented: no reading, position or channel meaning that the backend did not send.
 *    Unknown values are null and shown as "—", "NO DATA" or "No GPS coordinates configured";
 *  - channel labels are each controller's own configured tags (or "Unconfigured"); no channel is
 *    assumed to mean anything (no "DI1 = Pump");
 *  - popups are built from DOM nodes with textContent only (buildPopupNode), never from HTML strings.
 */
import type { ControllerListEntry } from '@/store/slices/controllerSlice';
import type { ControllerAlarm } from '@/lib/controllerAlarms';
import type { HierarchyScope, HierarchyTree } from '@/lib/hierarchy';
import type { GeoPoint, GroundReading, ManagedGroundSite } from '@/lib/groundSites';
import { UNASSIGNED, findPlant, findProject, findSite, matchesScope } from '@/lib/hierarchy';
import { ControllerThresholds, ControllerLinkState, currentAgeMs, linkStateFromAge } from '@/lib/controllerStatus';
import { analogReading, channelName } from '@/lib/controllerChannels';

// ─── Health ───────────────────────────────────────────────────────────────────

/** online = live and healthy; alarm = open alarm or sensor fault; stale = late data; offline; nodata = never reported. */
export type AssetHealth = 'online' | 'alarm' | 'stale' | 'offline' | 'nodata';
export type Freshness = 'LIVE' | 'STALE' | 'OFFLINE' | 'NO DATA';

export const HEALTH_LABELS: Record<AssetHealth, string> = {
  online: 'LIVE', alarm: 'ALARM / FAULT', stale: 'STALE', offline: 'OFFLINE', nodata: 'NO DATA',
};
/** Marker / bus colours: green healthy, red alarm or fault, amber stale, slate offline / no data. */
export const HEALTH_COLORS: Record<AssetHealth, string> = {
  online: '#10b981', alarm: '#ef4444', stale: '#f59e0b', offline: '#64748b', nodata: '#94a3b8',
};
const HEALTH_RANK: Record<AssetHealth, number> = { alarm: 4, stale: 3, offline: 2, nodata: 1, online: 0 };

/**
 * One colour for a group (bus line, site node): alarm if any child is in alarm; online only when
 * every child is online; stale when some are healthy or late and others are not; offline when none
 * reports; nodata when the group is empty or nothing has ever reported.
 */
export function aggregateHealth(list: AssetHealth[]): AssetHealth {
  if (!list.length) return 'nodata';
  if (list.includes('alarm')) return 'alarm';
  if (list.every((h) => h === 'online')) return 'online';
  if (list.some((h) => h === 'online' || h === 'stale')) return 'stale';
  if (list.every((h) => h === 'nodata')) return 'nodata';
  return 'offline';
}
export const worseHealth = (a: AssetHealth, b: AssetHealth): AssetHealth => (HEALTH_RANK[a] >= HEALTH_RANK[b] ? a : b);

/** Status filter buckets (the "Offline" filter covers stale, offline and never-reported assets). */
export type StatusFilter = 'all' | 'online' | 'alarm' | 'offline';
export function healthBucket(h: AssetHealth): Exclude<StatusFilter, 'all'> {
  if (h === 'online') return 'online';
  if (h === 'alarm') return 'alarm';
  return 'offline';
}

// ─── 4G controllers ───────────────────────────────────────────────────────────

export interface ChannelBadge {
  kind: 'DI' | 'DO' | 'AI' | 'AO';
  code: string;
  /** The configured tag, or "Unconfigured". */
  label: string;
  configured: boolean;
  /** "ON" / "OFF" / configured state text / "12.40 bar" / "—" when unavailable. */
  value: string;
  tone: 'on' | 'off' | 'value' | 'none';
}

export interface ControllerView {
  id: string;
  name: string;
  assetId: string | null;
  link: ControllerLinkState;
  ageMs: number | null;
  lastTelemetryAt: string | null;
  activeAlarms: number;
  health: AssetHealth;
  channels: ChannelBadge[];
  projectId: string | null;
  plantId: string | null;
  siteId: string | null;
  /** Declared text labels (legacy controllers without hierarchy links). */
  projectLabel: string | null;
  plantLabel: string | null;
  siteLabel: string | null;
}

export function controllerHealth(link: ControllerLinkState, activeAlarms: number): AssetHealth {
  if (activeAlarms > 0) return 'alarm';
  if (link === 'live') return 'online';
  if (link === 'stale') return 'stale';
  if (link === 'offline') return 'offline';
  return 'nodata';   // provisioning: never reported
}

const count = (n: unknown): number => (typeof n === 'number' && Number.isInteger(n) && n >= 0 ? Math.min(n, 64) : 0);

/**
 * Badges for the controller's channels. How many: the configured I/O counts, else what the last
 * telemetry carried. Labels: configured tags only. Values: only from telemetry, and only while the
 * controller is not offline ("—" otherwise).
 */
export function channelBadges(entry: ControllerListEntry, link: ControllerLinkState): ChannelBadge[] {
  const dev = entry.device.controller;
  const io = dev?.io;
  const st = entry.live?.state ?? null;
  const usable = st && link !== 'offline' && link !== 'provisioning' ? st : null;
  const n = {
    di: io ? count(io.di) : count(st?.di?.length),
    do: io ? count(io.do) : count(st?.do?.length),
    ai: io ? count(io.ai) : count(st?.aiV?.length),
    ao: io ? count(io.ao) : count(st?.aoV?.length),
  };
  const ch = dev?.channels;
  const out: ChannelBadge[] = [];
  const named = (kind: ChannelBadge['kind'], i: number, tag?: string) => {
    const { tag: t, code } = channelName(kind, i, tag);
    return { kind, code, label: t ?? 'Unconfigured', configured: !!t };
  };
  for (let i = 0; i < n.di; i++) {
    const c = ch?.di?.[i];
    const v = usable?.di?.[i];
    out.push({
      ...named('DI', i, c?.tag),
      value: typeof v === 'boolean' ? (v ? c?.onText || 'ON' : c?.offText || 'OFF') : '—',
      tone: typeof v === 'boolean' ? (v ? 'on' : 'off') : 'none',
    });
  }
  for (let i = 0; i < n.do; i++) {
    const v = usable?.do?.[i];
    out.push({ ...named('DO', i, ch?.do?.[i]?.tag), value: typeof v === 'boolean' ? (v ? 'ON' : 'OFF') : '—', tone: typeof v === 'boolean' ? (v ? 'on' : 'off') : 'none' });
  }
  for (let i = 0; i < n.ai; i++) {
    const c = ch?.ai?.[i];
    const r = analogReading(usable?.aiV?.[i], c);
    out.push({ ...named('AI', i, c?.tag), value: r.text === null ? '—' : `${r.text}${r.unit ? ` ${r.unit}` : ''}`, tone: r.text === null ? 'none' : 'value' });
  }
  for (let i = 0; i < n.ao; i++) {
    const v = usable?.aoV?.[i];
    const known = typeof v === 'number' && Number.isFinite(v);
    // AO channels carry no configured tags or scaling: raw volts, labelled "Unconfigured".
    out.push({ kind: 'AO', code: `AO${i + 1}`, label: 'Unconfigured', configured: false, value: known ? `${(v as number).toFixed(2)} V` : '—', tone: known ? 'value' : 'none' });
  }
  return out;
}

/** Open, active alarms per controller (deviceId → count). */
export function activeAlarmCounts(alarms: ControllerAlarm[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const a of alarms) if (a.active && a.status !== 'CLOSED') m.set(a.deviceId, (m.get(a.deviceId) ?? 0) + 1);
  return m;
}

export function controllerViews(
  entries: ControllerListEntry[], alarms: ControllerAlarm[], thresholds: ControllerThresholds, nowMono: number,
): ControllerView[] {
  const alarmCount = activeAlarmCounts(alarms);
  return entries.map((e) => {
    const ageMs = currentAgeMs(e.ageAnchor, nowMono);
    const neverReported = !e.live?.lastTelemetryAt && e.ageAnchor === null;
    const link: ControllerLinkState = neverReported ? 'provisioning' : linkStateFromAge(ageMs, thresholds);
    const activeAlarms = alarmCount.get(e.device._id) ?? 0;
    const reg = e.device.controller?.registration;
    return {
      id: e.device._id,
      name: e.device.name || e.device.controller?.assetId || e.device.controller?.controllerId || 'Controller',
      assetId: e.device.controller?.assetId ?? null,
      link, ageMs, lastTelemetryAt: e.live?.lastTelemetryAt ?? null,
      activeAlarms,
      health: controllerHealth(link, activeAlarms),
      channels: channelBadges(e, link),
      projectId: reg?.projectId ?? null, plantId: reg?.plantId ?? null, siteId: reg?.siteId ?? null,
      projectLabel: reg?.project?.trim() || null, plantLabel: reg?.plantName?.trim() || null, siteLabel: reg?.siteName?.trim() || null,
    };
  });
}

export const controllerInScope = (c: Pick<ControllerView, 'projectId' | 'plantId' | 'siteId'>, scope: HierarchyScope) =>
  matchesScope({ projectId: c.projectId ?? undefined, plantId: c.plantId ?? undefined, siteId: c.siteId ?? undefined }, scope);

// ─── Groundwater sites ────────────────────────────────────────────────────────

/**
 * Freshness window: no fresh reading for this long = OFFLINE, whatever the last status said. Same
 * default as the backend's staleness sweep (GROUND_STALE_TIMEOUT_MS, 90 s), which also broadcasts
 * the offline transition; this local check covers a socket that missed it.
 */
export const GROUND_FRESH_MS = 90_000;

/** Same rule as the backend reports (services/reports/groundReports.ts isFaultStatus). */
export const isGroundFaultStatus = (s: unknown): boolean => typeof s === 'string' && s.trim() !== '' && !/^(ok|valid|normal|good)$/i.test(s.trim());

/**
 * LIVE only with BOTH a status that is not 'offline' AND a fresh reading (telemetryAt is the
 * backend's last FRESH telemetry; a retained replay never sets it). A powered-off controller
 * never stays LIVE: its last reading ages out after GROUND_FRESH_MS.
 */
export function groundFreshness(telemetryAt: string | null, lwt: 'online' | 'offline' | null, nowMs: number): Freshness {
  if (lwt === 'offline') return 'OFFLINE';
  const t = telemetryAt ? Date.parse(telemetryAt) : NaN;
  if (!Number.isFinite(t)) return 'NO DATA';
  return nowMs - t <= GROUND_FRESH_MS ? 'LIVE' : 'OFFLINE';
}

export function groundHealth(freshness: Freshness, reading: GroundReading | null): AssetHealth {
  if (freshness === 'NO DATA') return 'nodata';
  if (freshness === 'OFFLINE') return 'offline';
  if (reading && (isGroundFaultStatus(reading.level_status) || isGroundFaultStatus(reading.temperature_status))) return 'alarm';
  return freshness === 'LIVE' ? 'online' : 'stale';
}

/** Live values for one site (REST list first, then socket events). */
export interface GroundLive {
  telemetry: GroundReading | null;
  telemetryAt: string | null;
  status: 'online' | 'offline' | null;
}

export interface GroundView {
  key: string;            // siteTopic
  id: string;             // GroundSite id
  name: string;
  siteId: string;
  enabled: boolean;
  freshness: Freshness;
  health: AssetHealth;
  fault: boolean;
  reading: GroundReading | null;
  telemetryAt: string | null;
  coordinates: GeoPoint | null;
  projectId: string | null;
  plantId: string | null;
  hierarchySiteId: string | null;
}

export function groundViews(sites: ManagedGroundSite[], live: Map<string, GroundLive>, nowMs: number): GroundView[] {
  return sites.map((s) => {
    const l = live.get(s.siteTopic);
    const reading = l ? l.telemetry : s.telemetry;
    const telemetryAt = l ? l.telemetryAt : s.telemetryAt;
    const lwt = l ? l.status : s.status;
    const freshness = s.enabled ? groundFreshness(telemetryAt, lwt, nowMs) : 'OFFLINE';
    const fault = !!reading && (isGroundFaultStatus(reading.level_status) || isGroundFaultStatus(reading.temperature_status));
    return {
      key: s.siteTopic, id: s.id, name: s.displayName || s.siteId, siteId: s.siteId, enabled: s.enabled,
      freshness, health: groundHealth(freshness, reading), fault, reading, telemetryAt,
      coordinates: s.coordinates, projectId: s.projectId, plantId: s.plantId, hierarchySiteId: s.hierarchySiteId,
    };
  });
}

export const groundInScope = (g: Pick<GroundView, 'projectId' | 'plantId' | 'hierarchySiteId'>, scope: HierarchyScope) =>
  matchesScope({ projectId: g.projectId ?? undefined, plantId: g.plantId ?? undefined, siteId: g.hierarchySiteId ?? undefined }, scope);

/** Live socket event → updated GroundLive (unknown shapes ignored). */
export function applyGroundEvent(prev: GroundLive | undefined, event: 'telemetry' | 'status', data: unknown, pick: (t: unknown) => GroundReading | null): GroundLive | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  const base: GroundLive = prev ?? { telemetry: null, telemetryAt: null, status: null };
  if (event === 'telemetry') {
    const reading = pick(d.telemetry);
    const at = typeof d.receivedAt === 'string' && Number.isFinite(Date.parse(d.receivedAt)) ? d.receivedAt : null;
    if (!reading || !at) return null;
    // A retained replay shows the last values but is not fresh and not proof of life.
    if (d.retained === true) return { ...base, telemetry: reading };
    return { ...base, telemetry: reading, telemetryAt: at, status: 'online' };
  }
  return d.status === 'online' || d.status === 'offline' ? { ...base, status: d.status } : null;
}

/** Well schematic: water line position on a labelled scale (rounded up to 10 m). Unknown → null. */
export function wellLevelScale(bglM: number | undefined): { scaleM: number; pct: number; aboveGround: boolean } | null {
  if (typeof bglM !== 'number' || !Number.isFinite(bglM)) return null;
  if (bglM <= 0) return { scaleM: 10, pct: 100, aboveGround: bglM < 0 };
  const scaleM = Math.max(10, Math.ceil(bglM / 10) * 10);
  return { scaleM, pct: Math.max(0, Math.min(100, 100 - (bglM / scaleM) * 100)), aboveGround: false };
}

export const fmtNum = (v: number | undefined, decimals: number, unit = ''): string =>
  typeof v === 'number' && Number.isFinite(v) ? `${v.toFixed(decimals)}${unit ? ` ${unit}` : ''}` : '—';

// ─── Hierarchy labels ─────────────────────────────────────────────────────────

export function hierarchyPath(tree: HierarchyTree | null, ids: { projectId?: string | null; plantId?: string | null; siteId?: string | null },
  fallback: { project?: string | null; plant?: string | null; site?: string | null } = {}): string {
  const parts = [
    (ids.projectId ? findProject(tree, ids.projectId)?.name : null) || fallback.project || null,
    (ids.plantId ? findPlant(tree, ids.plantId)?.name : null) || fallback.plant || null,
    (ids.siteId ? findSite(tree, ids.siteId)?.name : null) || fallback.site || null,
  ];
  return parts.some(Boolean) ? parts.map((p) => p || '—').join(' / ') : 'Not linked to a project';
}

// ─── GIS map assets ───────────────────────────────────────────────────────────

export type AssetKind = 'controllers' | 'ground';
export type AssetKindFilter = 'all' | AssetKind;

export interface MapLink { label: string; href: string }
export interface MapAsset {
  key: string;
  kind: AssetKind;
  name: string;
  hierarchy: string;
  health: AssetHealth;
  freshness: Freshness;
  position: GeoPoint | null;
  /** Why the asset is not on the map (null when it is). */
  unmappedReason: string | null;
  /** Where to add or fix its coordinates / link. */
  editHref: string;
  editLabel: string;
  activeAlarms: number;
  stats: Array<[string, string]>;
  links: MapLink[];
  lastUpdate: string | null;
}

const NO_GPS = 'No GPS coordinates configured';
const freshnessOf = (h: AssetHealth, link: ControllerLinkState[]): Freshness => {
  if (link.includes('live')) return link.every((l) => l === 'live') ? 'LIVE' : 'STALE';
  if (link.includes('stale')) return 'STALE';
  if (h === 'nodata') return 'NO DATA';
  return 'OFFLINE';
};
const latest = (xs: Array<string | null>): string | null => xs.filter((x): x is string => !!x).sort().pop() ?? null;
const controllerHref = (id: string) => `/scada/controllers/${encodeURIComponent(id)}`;

/**
 * Map assets: one marker per hierarchy Site that has 4G controllers (Site.coordinates), one per
 * Groundwater site (GroundSite.coordinates). Controllers without a site link, sites without GPS
 * and wells without GPS become unmapped entries (never placed at a guessed position).
 */
export function buildMapAssets(tree: HierarchyTree | null, controllers: ControllerView[], grounds: GroundView[]): MapAsset[] {
  const out: MapAsset[] = [];
  const bySite = new Map<string, ControllerView[]>();
  for (const c of controllers) {
    if (!c.siteId) {
      out.push({
        key: `ctrl:${c.id}`, kind: 'controllers', name: c.name,
        hierarchy: hierarchyPath(tree, c, { project: c.projectLabel, plant: c.plantLabel, site: c.siteLabel }),
        health: c.health, freshness: freshnessOf(c.health, [c.link]), position: null,
        unmappedReason: 'Not linked to a hierarchy site', editHref: controllerHref(c.id), editLabel: 'Link to a site',
        activeAlarms: c.activeAlarms,
        stats: [['Controllers online', c.link === 'live' ? '1 / 1' : '0 / 1'], ['Active alarms', String(c.activeAlarms)]],
        links: [{ label: `Open ${c.name}`, href: controllerHref(c.id) }], lastUpdate: c.lastTelemetryAt,
      });
      continue;
    }
    const list = bySite.get(c.siteId) ?? [];
    list.push(c);
    bySite.set(c.siteId, list);
  }
  for (const [siteId, list] of bySite) {
    const site = findSite(tree, siteId);
    const health = aggregateHealth(list.map((c) => c.health));
    const alarms = list.reduce((n, c) => n + c.activeAlarms, 0);
    const online = list.filter((c) => c.link === 'live').length;
    const first = list[0];
    out.push({
      key: `site:${siteId}`, kind: 'controllers',
      name: site?.name || first.siteLabel || 'Site',
      hierarchy: hierarchyPath(tree, { projectId: first.projectId, plantId: first.plantId, siteId }, { project: first.projectLabel, plant: first.plantLabel, site: first.siteLabel }),
      health, freshness: freshnessOf(health, list.map((c) => c.link)),
      position: site?.coordinates ?? null,
      unmappedReason: site ? (site.coordinates ? null : NO_GPS) : 'Site not visible in your hierarchy',
      editHref: '/scada/hierarchy', editLabel: 'Add coordinates in Projects & Sites',
      activeAlarms: alarms,
      stats: [['Controllers online', `${online} / ${list.length}`], ['Active alarms', String(alarms)]],
      links: list.slice(0, 8).map((c) => ({ label: `Open ${c.name}`, href: controllerHref(c.id) })),
      lastUpdate: latest(list.map((c) => c.lastTelemetryAt)),
    });
  }
  for (const g of grounds) {
    const r = g.reading;
    out.push({
      key: `ground:${g.key}`, kind: 'ground', name: g.name,
      hierarchy: hierarchyPath(tree, { projectId: g.projectId, plantId: g.plantId, siteId: g.hierarchySiteId }),
      health: g.health, freshness: g.freshness, position: g.coordinates,
      unmappedReason: g.coordinates ? null : NO_GPS,
      editHref: '/scada/ground-monitoring', editLabel: 'Add coordinates in Manage Sites',
      activeAlarms: g.fault ? 1 : 0,
      stats: [
        ['Water level', fmtNum(r?.water_level_bgl_m, 2, 'm BGL')],
        ['Temperature', fmtNum(r?.temperature_c, 1, '°C')],
        ['Signal', fmtNum(r?.signal_csq, 0, 'CSQ')],
        ['Sensor', g.fault ? `FAULT (${[r?.level_status, r?.temperature_status].filter((s) => isGroundFaultStatus(s)).join(', ')})` : r ? 'OK' : '—'],
      ],
      links: [{ label: 'Open Ground Monitoring', href: '/scada/ground-monitoring' }],
      lastUpdate: g.telemetryAt,
    });
  }
  return out;
}

export function filterAssets(assets: MapAsset[], kind: AssetKindFilter, status: StatusFilter): MapAsset[] {
  return assets.filter((a) => (kind === 'all' || a.kind === kind) && (status === 'all' || healthBucket(a.health) === status));
}

export interface MapKpis { mapped: number; online: number; activeAlarms: number; offline: number; unmapped: number }
/** KPI strip over the currently filtered assets. */
export function mapKpis(assets: MapAsset[]): MapKpis {
  const k: MapKpis = { mapped: 0, online: 0, activeAlarms: 0, offline: 0, unmapped: 0 };
  for (const a of assets) {
    if (a.position) k.mapped++; else k.unmapped++;
    if (a.health === 'online') k.online++;
    if (healthBucket(a.health) === 'offline') k.offline++;
    k.activeAlarms += a.activeAlarms;
  }
  return k;
}

export const INDIA_CENTER: [number, number] = [20.5937, 78.9629];
export const INDIA_ZOOM = 5;

/** Map view for these points: India by default, one point centred at zoom 13, else fitted bounds. */
export function mapView(points: GeoPoint[]):
  { kind: 'default'; center: [number, number]; zoom: number } | { kind: 'point'; center: [number, number]; zoom: number } | { kind: 'bounds'; bounds: [[number, number], [number, number]] } {
  if (!points.length) return { kind: 'default', center: INDIA_CENTER, zoom: INDIA_ZOOM };
  if (points.length === 1) return { kind: 'point', center: [points[0].latitude, points[0].longitude], zoom: 13 };
  const lats = points.map((p) => p.latitude);
  const lngs = points.map((p) => p.longitude);
  return { kind: 'bounds', bounds: [[Math.min(...lats), Math.min(...lngs)], [Math.max(...lats), Math.max(...lngs)]] };
}

// ─── XSS-safe popup ───────────────────────────────────────────────────────────

/** The subset of a DOM element the popup builder uses (tests pass a fake document). */
export interface DomNodeLike {
  className: string;
  textContent: string | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  appendChild(child: any): unknown;
  setAttribute(name: string, value: string): void;
}

/** Only same-app paths: "/scada/…" — never a scheme, protocol-relative URL or backslash trick. */
export const isSafeInternalHref = (href: string): boolean => /^\/(?!\/)[A-Za-z0-9/_\-.%?=&]*$/.test(href) && !href.includes('\\');

/**
 * Popup content as DOM nodes. Every database string goes through textContent; links only get
 * internal paths that pass isSafeInternalHref. No innerHTML, no HTML strings.
 */
export function buildPopupNode<N extends DomNodeLike>(
  doc: { createElement(tag: string): N }, a: MapAsset, formatTime: (iso: string) => string = (iso) => new Date(iso).toLocaleString(),
): N {
  const el = (tag: string, cls: string, text?: string) => {
    const n = doc.createElement(tag);
    n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const root = el('div', 'spaceiot-popup');
  root.appendChild(el('div', 'spaceiot-popup-kind', a.kind === 'ground' ? 'Groundwater well' : '4G controller site'));
  root.appendChild(el('div', 'spaceiot-popup-title', a.name));
  root.appendChild(el('div', 'spaceiot-popup-path', a.hierarchy));
  const status = el('div', 'spaceiot-popup-status');
  status.appendChild(el('span', `spaceiot-badge spaceiot-badge-${a.health}`, HEALTH_LABELS[a.health]));
  status.appendChild(el('span', 'spaceiot-popup-fresh', `${a.freshness}${a.lastUpdate ? ` · ${formatTime(a.lastUpdate)}` : ''}`));
  root.appendChild(status);
  const table = el('dl', 'spaceiot-popup-stats');
  for (const [k, v] of a.stats) {
    table.appendChild(el('dt', '', k));
    table.appendChild(el('dd', '', v));
  }
  if (a.position) {
    table.appendChild(el('dt', '', 'GPS'));
    table.appendChild(el('dd', '', `${a.position.latitude.toFixed(5)}, ${a.position.longitude.toFixed(5)}`));
  }
  root.appendChild(table);
  const links = el('div', 'spaceiot-popup-links');
  for (const l of a.links) {
    if (!isSafeInternalHref(l.href)) continue;
    const link = el('a', 'spaceiot-popup-link', l.label);
    link.setAttribute('href', l.href);
    links.appendChild(link);
  }
  root.appendChild(links);
  return root;
}

// ─── SLD topology ─────────────────────────────────────────────────────────────

export interface SldSite {
  key: string;
  label: string;
  health: AssetHealth;
  controllers: ControllerView[];
  wells: GroundView[];
}
export interface SldBus {
  key: string;
  label: string;
  health: AssetHealth;
  sites: SldSite[];
}
export interface SldTopology {
  title: string;
  buses: SldBus[];
  empty: boolean;
  counts: { controllers: number; wells: number; online: number; alarm: number; stale: number; offline: number };
}

/**
 * Plant header buses → site nodes → controllers and wells, from the scoped assets. Assets without a
 * plant go on a "Not linked to a plant" bus; without a site, on a "No site" node. A selected site is
 * shown even when empty. Nothing is added that the data does not contain.
 */
export function buildSldTopology(tree: HierarchyTree | null, scope: HierarchyScope, controllers: ControllerView[], grounds: GroundView[]): SldTopology {
  const buses = new Map<string, SldBus>();
  const busFor = (plantId: string | null) => {
    const key = plantId ?? '—';
    let b = buses.get(key);
    if (!b) {
      const plant = plantId ? findPlant(tree, plantId) : null;
      const project = plant ? findProject(tree, plant.projectId) : null;
      b = { key, label: plant ? `${project ? `${project.name} / ` : ''}${plant.name}` : 'Not linked to a plant', health: 'nodata', sites: [] };
      buses.set(key, b);
    }
    return b;
  };
  const siteFor = (bus: SldBus, siteId: string | null, fallback: string | null) => {
    const key = siteId ?? `none:${bus.key}`;
    let s = bus.sites.find((x) => x.key === key);
    if (!s) {
      s = { key, label: (siteId ? findSite(tree, siteId)?.name : null) || fallback || 'No site', health: 'nodata', controllers: [], wells: [] };
      bus.sites.push(s);
    }
    return s;
  };
  if (scope.siteId) {
    const site = findSite(tree, scope.siteId);
    if (site) siteFor(busFor(site.plantId), site.id, site.name);
  }
  for (const c of controllers) siteFor(busFor(c.plantId), c.siteId, c.siteId ? c.siteLabel : null).controllers.push(c);
  for (const g of grounds) siteFor(busFor(g.plantId), g.hierarchySiteId, null).wells.push(g);
  for (const b of buses.values()) {
    for (const s of b.sites) s.health = aggregateHealth([...s.controllers.map((c) => c.health), ...s.wells.map((w) => w.health)]);
    b.sites.sort((x, y) => Number(x.key.startsWith('none:')) - Number(y.key.startsWith('none:')) || x.label.localeCompare(y.label));
    const all = b.sites.flatMap((s) => [...s.controllers.map((c) => c.health), ...s.wells.map((w) => w.health)]);
    b.health = aggregateHealth(all);
  }
  const list = [...buses.values()].sort((x, y) => Number(x.key === '—') - Number(y.key === '—') || x.label.localeCompare(y.label));
  const healths = [...controllers.map((c) => c.health), ...grounds.map((g) => g.health)];
  const title = scope.projectId === UNASSIGNED ? 'Not linked to a project'
    : [scope.projectId ? findProject(tree, scope.projectId)?.name : null, scope.plantId ? findPlant(tree, scope.plantId)?.name : null, scope.siteId ? findSite(tree, scope.siteId)?.name : null]
      .filter(Boolean).join(' › ') || 'All projects';
  return {
    title,
    buses: list,
    empty: controllers.length === 0 && grounds.length === 0,
    counts: {
      controllers: controllers.length, wells: grounds.length,
      online: healths.filter((h) => h === 'online').length,
      alarm: healths.filter((h) => h === 'alarm').length,
      stale: healths.filter((h) => h === 'stale').length,
      offline: healths.filter((h) => h === 'offline' || h === 'nodata').length,
    },
  };
}
