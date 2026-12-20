/**
 * Ground Monitoring site registry client (SCADA › Ground Monitoring › Manage Sites).
 *
 *   GET    /api/ground-monitoring/sites       { prefix, requireRegistered, sites[], unregistered[]? }
 *   POST   /api/ground-monitoring/sites       { siteTopic, displayName?, enabled?, owner?, coordinates? }
 *   PATCH  /api/ground-monitoring/sites/:id   { displayName?, enabled?, owner?, coordinates? }
 *   coordinates = { latitude, longitude } (WGS-84, both or neither) or null to clear.
 *   DELETE /api/ground-monitoring/sites/:id
 *
 * The backend (controllers/groundSiteController.ts) decides: engineers register sites for
 * themselves and edit only their own; admin / super_admin see every site, may assign any active
 * user as owner and also receive `unregistered` (live or dropped site topics not in the registry).
 * The role checks here only decide what the UI offers. Who may VIEW a site (GroundSite.allowedUsers)
 * is managed only in the Admin Panel (lib/groundSiteAccess.ts); a site shared with the caller
 * comes back with `shared: true`: its site settings are view only (no edit / delete), while calibration
 * on it follows the role (lib/groundCalibrationBridge.ts canCalibrateGroundSite).
 */
import { API_ENDPOINTS } from '@/lib/config';
import { apiFetch } from '@/lib/apiFetch';

/** Same list as backend GROUND_SITE_MANAGE_ROLES (services/groundSiteAccess.ts). */
export const GROUND_SITE_MANAGE_ROLES: readonly string[] = ['super_admin', 'admin', 'engineer'];
export const canManageGroundSites = (role: unknown): boolean => GROUND_SITE_MANAGE_ROLES.includes(String(role));
/** Only administrators see every site and may register a site for another user. */
export const canAssignGroundSiteOwner = (role: unknown): boolean => role === 'admin' || role === 'super_admin';

/** Same rule as the backend SITE_ID_REGEX. */
export const GROUND_SITE_ID_REGEX = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,64}$/;
const TOPIC_REGEX = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){1,5}$/;
export const DEFAULT_GROUND_PREFIX = 'capuf/glt500t';

export interface GeoPoint { latitude: number; longitude: number }

/** The latest reading the backend holds for a site (only the fields the overview screens show). */
export interface GroundReading {
  water_level_bgl_m?: number;
  temperature_c?: number;
  signal_csq?: number;
  level_status?: string;
  temperature_status?: string;
}

/** Telemetry object → GroundReading (finite numbers / short strings only); null when nothing usable. */
export function pickGroundReading(raw: unknown): GroundReading | null {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Record<string, unknown>;
  const out: GroundReading = {};
  for (const k of ['water_level_bgl_m', 'temperature_c', 'signal_csq'] as const) {
    if (typeof t[k] === 'number' && Number.isFinite(t[k])) out[k] = t[k] as number;
  }
  for (const k of ['level_status', 'temperature_status'] as const) {
    if (typeof t[k] === 'string' && (t[k] as string).trim()) out[k] = (t[k] as string).trim().slice(0, 32);
  }
  return Object.keys(out).length ? out : null;
}

/** A valid WGS-84 point, else null (never a default position). */
export function pickGeoPoint(raw: unknown): GeoPoint | null {
  if (!raw || typeof raw !== 'object') return null;
  const { latitude, longitude } = raw as Record<string, unknown>;
  return typeof latitude === 'number' && typeof longitude === 'number' && Number.isFinite(latitude) && Number.isFinite(longitude)
    && latitude >= -90 && latitude <= 90 && longitude >= -180 && longitude <= 180 ? { latitude, longitude } : null;
}

export interface ManagedGroundSite {
  id: string;
  siteTopic: string;
  siteId: string;
  displayName: string;
  enabled: boolean;
  owner: string | null;
  ownerName: string | null;
  ownerEmail: string | null;
  status: 'online' | 'offline' | null;
  telemetryAt: string | null;
  coordinates: GeoPoint | null;
  projectId: string | null;
  plantId: string | null;
  hierarchySiteId: string | null;
  /** Latest cached reading (null = none since the backend started). */
  telemetry: GroundReading | null;
  /** true: shared with the caller through Admin Panel › Site Access; site settings view only (no edit / delete). */
  shared: boolean;
}

export interface UnregisteredGroundSite {
  siteTopic: string;
  siteId: string;
  lastSeenAt: string | null;
  /** true: its messages are being dropped by the allowlist. */
  dropped: boolean;
}

export interface GroundSiteList {
  prefix: string;
  requireRegistered: boolean;
  sites: ManagedGroundSite[];
  unregistered: UnregisteredGroundSite[];
}

const str = (v: unknown, max: number): string | null => (typeof v === 'string' ? v.slice(0, max) : null);
const iso = (v: unknown): string | null => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);

/** GET /sites body → list (malformed entries dropped). */
export function parseGroundSiteList(body: unknown): GroundSiteList {
  const b = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const prefix = typeof b.prefix === 'string' && TOPIC_REGEX.test(`${b.prefix}/x`) ? b.prefix : DEFAULT_GROUND_PREFIX;
  const sites: ManagedGroundSite[] = [];
  for (const raw of Array.isArray(b.sites) ? b.sites : []) {
    if (!raw || typeof raw !== 'object') continue;
    const x = raw as Record<string, unknown>;
    if (typeof x.id !== 'string' || !x.id || typeof x.siteTopic !== 'string' || !TOPIC_REGEX.test(x.siteTopic) || typeof x.siteId !== 'string') continue;
    sites.push({
      id: x.id.slice(0, 64),
      siteTopic: x.siteTopic,
      siteId: x.siteId.slice(0, 64),
      displayName: (str(x.displayName, 120) ?? '').trim(),
      enabled: x.enabled !== false,
      owner: str(x.owner, 64),
      ownerName: str(x.ownerName, 120),
      ownerEmail: str(x.ownerEmail, 200),
      status: x.status === 'online' || x.status === 'offline' ? x.status : null,
      telemetryAt: iso(x.telemetryAt),
      coordinates: pickGeoPoint(x.coordinates),
      projectId: str(x.projectId, 64),
      plantId: str(x.plantId, 64),
      hierarchySiteId: str(x.hierarchySiteId, 64),
      telemetry: pickGroundReading(x.telemetry),
      shared: x.shared === true,
    });
  }
  const unregistered: UnregisteredGroundSite[] = [];
  for (const raw of Array.isArray(b.unregistered) ? b.unregistered : []) {
    if (!raw || typeof raw !== 'object') continue;
    const x = raw as Record<string, unknown>;
    if (typeof x.siteTopic !== 'string' || !TOPIC_REGEX.test(x.siteTopic) || typeof x.siteId !== 'string') continue;
    if (sites.some((s) => s.siteTopic === x.siteTopic)) continue;
    unregistered.push({ siteTopic: x.siteTopic, siteId: x.siteId.slice(0, 64), lastSeenAt: iso(x.lastSeenAt), dropped: x.dropped === true });
  }
  return { prefix, requireRegistered: b.requireRegistered === true, sites, unregistered };
}

/** "Village Well 3" / "bw3" when unnamed. */
export const groundSiteName = (s: { displayName: string; siteId: string }): string => s.displayName || s.siteId;

/** Owner column: "Name · email", "Name", "email", or "—". */
export function groundSiteOwnerLabel(s: Pick<ManagedGroundSite, 'ownerName' | 'ownerEmail' | 'owner'>): string {
  if (s.ownerName && s.ownerEmail) return `${s.ownerName} · ${s.ownerEmail}`;
  return s.ownerName || s.ownerEmail || (s.owner ? 'Unknown user' : '—');
}

/**
 * Site ID typed in the form → siteTopic. A bare ID gets the broker prefix ("bw3" → "capuf/glt500t/bw3");
 * a full topic under the prefix is accepted as is.
 */
export function siteTopicFromInput(input: string, prefix: string): { ok: true; siteTopic: string; siteId: string } | { ok: false; message: string } {
  const v = input.trim();
  if (!v) return { ok: false, message: 'Enter the site ID (for example bw3).' };
  const siteId = v.startsWith(`${prefix}/`) ? v.slice(prefix.length + 1) : v;
  if (!GROUND_SITE_ID_REGEX.test(siteId)) {
    return { ok: false, message: `Site ID may use letters, digits, ".", "_" and "-" (up to 64 characters), or the full topic ${prefix}/<siteId>.` };
  }
  return { ok: true, siteTopic: `${prefix}/${siteId}`, siteId };
}

export interface GroundSiteForm {
  /** Site ID or full topic; only used when creating (siteTopic is immutable). */
  siteId: string;
  displayName: string;
  enabled: boolean;
  /** Owner user id; '' = the signed-in user. */
  owner: string;
  /** Decimal degrees as typed; both blank = no GPS position. */
  latitude: string;
  longitude: string;
}

export const emptyGroundSiteForm = (siteId = ''): GroundSiteForm => ({ siteId, displayName: '', enabled: true, owner: '', latitude: '', longitude: '' });
export const formFromGroundSite = (s: ManagedGroundSite): GroundSiteForm => ({
  siteId: s.siteId, displayName: s.displayName, enabled: s.enabled, owner: s.owner ?? '',
  latitude: s.coordinates ? String(s.coordinates.latitude) : '', longitude: s.coordinates ? String(s.coordinates.longitude) : '',
});

/**
 * Latitude / longitude inputs → point. Both blank = none (clears it); one blank, not a number or out
 * of range (-90..90 / -180..180) = error. Same rules as the backend validateGroundCoordinates.
 */
export function parseCoordinateInputs(latitude: string, longitude: string): { ok: true; value: GeoPoint | null } | { ok: false; message: string } {
  const lat = (latitude ?? '').trim();
  const lng = (longitude ?? '').trim();
  if (!lat && !lng) return { ok: true, value: null };
  if (!lat || !lng) return { ok: false, message: 'Enter both latitude and longitude, or leave both empty.' };
  const num = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)$/;
  if (!num.test(lat) || !num.test(lng)) return { ok: false, message: 'Latitude and longitude must be decimal degrees, e.g. 18.5204 and 73.8567.' };
  const a = Number(lat);
  const b = Number(lng);
  if (a < -90 || a > 90) return { ok: false, message: 'Latitude must be from -90 to 90.' };
  if (b < -180 || b > 180) return { ok: false, message: 'Longitude must be from -180 to 180.' };
  return { ok: true, value: { latitude: a, longitude: b } };
}

export const formatGeoPoint = (p: GeoPoint): string => `${p.latitude.toFixed(5)}, ${p.longitude.toFixed(5)}`;

export const MAX_DISPLAY_NAME = 120;

/** POST body from the form; owner only when an administrator picked someone. */
export function createGroundSiteBody(form: GroundSiteForm, prefix: string, canAssignOwner: boolean):
  { ok: true; body: Record<string, unknown> } | { ok: false; message: string } {
  const topic = siteTopicFromInput(form.siteId, prefix);
  if (!topic.ok) return topic;
  const displayName = form.displayName.trim();
  if (displayName.length > MAX_DISPLAY_NAME) return { ok: false, message: `Display name is limited to ${MAX_DISPLAY_NAME} characters.` };
  const coords = parseCoordinateInputs(form.latitude, form.longitude);
  if (!coords.ok) return coords;
  const body: Record<string, unknown> = { siteTopic: topic.siteTopic, enabled: form.enabled };
  if (displayName) body.displayName = displayName;
  if (coords.value) body.coordinates = coords.value;
  if (canAssignOwner && form.owner) body.owner = form.owner;
  return { ok: true, body };
}

/** PATCH body: only what changed (an empty body means nothing to save). */
export function updateGroundSiteBody(form: GroundSiteForm, site: ManagedGroundSite, canAssignOwner: boolean):
  { ok: true; body: Record<string, unknown> } | { ok: false; message: string } {
  const displayName = form.displayName.trim();
  if (displayName.length > MAX_DISPLAY_NAME) return { ok: false, message: `Display name is limited to ${MAX_DISPLAY_NAME} characters.` };
  const coords = parseCoordinateInputs(form.latitude, form.longitude);
  if (!coords.ok) return coords;
  const body: Record<string, unknown> = {};
  if (displayName !== site.displayName) body.displayName = displayName;
  const before = site.coordinates;
  const after = coords.value;
  if ((before === null) !== (after === null) || (before && after && (before.latitude !== after.latitude || before.longitude !== after.longitude))) {
    body.coordinates = after;
  }
  if (form.enabled !== site.enabled) body.enabled = form.enabled;
  if (canAssignOwner && form.owner && form.owner !== site.owner) body.owner = form.owner;
  return { ok: true, body };
}

export interface OwnerOption { id: string; label: string; role: string }

/** GET /api/admin/users body → active users as owner choices ("Name · email (role)"). */
export function parseOwnerOptions(body: unknown): OwnerOption[] {
  const list = body && typeof body === 'object' ? (body as { users?: unknown }).users : null;
  if (!Array.isArray(list)) return [];
  const out: OwnerOption[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const u = raw as Record<string, unknown>;
    const id = typeof u._id === 'string' ? u._id : typeof u.id === 'string' ? u.id : null;
    if (!id || u.isActive === false) continue;
    const name = str(u.name, 120) ?? '';
    const email = str(u.email, 200) ?? '';
    const role = str(u.role, 40) ?? '';
    out.push({ id, role, label: `${[name, email].filter(Boolean).join(' · ') || id}${role ? ` (${role})` : ''}` });
  }
  return out.sort((a, b) => a.label.localeCompare(b.label));
}

// ─── Network ─────────────────────────────────────────────────────────────────

export type Result<T> = { ok: true; data: T } | { ok: false; message: string; status?: number };

const OFFLINE = 'Cannot reach the server. Check your connection and try again.';

function statusText(status: number): string {
  if (status === 401) return 'Your session has expired. Please sign in again.';
  if (status === 403) return 'You do not have permission to manage Ground Monitoring sites.';
  if (status === 404) return 'That site no longer exists or is not yours.';
  if (status === 409) return 'That site is already registered.';
  if (status === 429) return 'Too many requests. Please wait a moment and try again.';
  if (status >= 500) return 'The server had a problem. Please try again.';
  return `Unexpected response from the server (HTTP ${status}).`;
}

async function failure(res: Response): Promise<{ ok: false; message: string; status: number }> {
  let message = '';
  try {
    const body = await res.json();
    if (typeof body?.message === 'string') message = body.message;
    else if (typeof body?.error === 'string') message = body.error;
  } catch { /* not JSON */ }
  return { ok: false, message: message || statusText(res.status), status: res.status };
}

async function send(url: string, init: RequestInit = {}): Promise<Response | null> {
  try {
    return await apiFetch(url, { cache: 'no-store', ...init });
  } catch {
    return null;
  }
}

const jsonInit = (method: string, body: unknown): RequestInit => ({
  method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

export async function fetchGroundSiteList(): Promise<Result<GroundSiteList>> {
  const res = await send(API_ENDPOINTS.GROUND_SITES);
  if (!res) return { ok: false, message: OFFLINE };
  if (!res.ok) return failure(res);
  try {
    return { ok: true, data: parseGroundSiteList(await res.json()) };
  } catch {
    return { ok: false, message: 'The server returned an unexpected response.' };
  }
}

async function write(url: string, init: RequestInit): Promise<Result<true>> {
  const res = await send(url, init);
  if (!res) return { ok: false, message: OFFLINE };
  if (!res.ok) return failure(res);
  return { ok: true, data: true };
}

export const createGroundSite = (body: Record<string, unknown>) => write(API_ENDPOINTS.GROUND_SITES, jsonInit('POST', body));
export const updateGroundSite = (id: string, body: Record<string, unknown>) => write(API_ENDPOINTS.GROUND_SITE(id), jsonInit('PATCH', body));
export const deleteGroundSite = (id: string) => write(API_ENDPOINTS.GROUND_SITE(id), { method: 'DELETE' });

/** Active users an administrator may assign (GET /api/admin/users; admins only). */
export async function fetchOwnerOptions(): Promise<Result<OwnerOption[]>> {
  const res = await send(`${API_ENDPOINTS.ADMIN_USERS}?status=active&limit=100`);
  if (!res) return { ok: false, message: OFFLINE };
  if (!res.ok) return failure(res);
  try {
    return { ok: true, data: parseOwnerOptions(await res.json()) };
  } catch {
    return { ok: false, message: 'The server returned an unexpected response.' };
  }
}
