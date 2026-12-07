/**
 * Plug & Approve inbox — PURE helpers (no runtime imports, so node tests load this file directly).
 *
 * A controller flashed with a batch-token config.h that is not registered yet calls bootstrap,
 * gets 404 CONTROLLER_PENDING_APPROVAL and retries every ~60 s. The backend lists it here
 * (GET /api/controllers/pending, engineer / admin / super_admin, scoped). Approving registers it
 * with the reported IMEI / MAC / ICCID / board profile and arms it, so the next retry bootstraps.
 * The backend re-checks everything (token state, exact pinout match, scope, duplicates).
 */

export const PENDING_POLL_MS = 30_000;
export const APPROVED_HINT = 'Approved & armed — device will come online automatically within 60 seconds.';
export const APPROVE_ARM_DEFAULT_MINUTES = 1440;
export const APPROVE_ARM_MAX_MINUTES = 1440;
/** Same rules as the backend (ASSET_ID_REGEX after upper-casing; APN_REGEX). */
const CONTROLLER_ID_PATTERN = /^[A-Z0-9][A-Z0-9_-]{1,39}$/;
const APN_RULE = /^[A-Za-z0-9][A-Za-z0-9.\-_]{0,62}$/;
const OBJECT_ID = /^[a-f0-9]{24}$/i;

export type PendingStatus = 'PENDING' | 'APPROVED' | 'REJECTED';
export type PinoutIssue = 'PROFILE_UNKNOWN' | 'PROFILE_ARCHIVED' | 'PINOUT_MISMATCH';

export interface PendingDevice {
  id: string;
  status: PendingStatus;
  imei: string;
  macAddress: string | null;
  simIccid: string | null;
  /** The reported MAC already belongs to another controller (approval would be refused). */
  macAlreadyRegistered: boolean;
  board: {
    code: string; hardwareRevision: string; pinoutHash: string;
    valid: boolean; issue: PinoutIssue | null;
    profileId: string | null; profileName: string | null; expectedPinoutHash: string | null;
  };
  firmwareVersion: string | null;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  attemptCount: number;
  token: { id: string | null; name: string | null; tokenPrefix: string | null; state: string };
  scope: {
    projectId: string | null; plantId: string | null; siteId: string | null;
    names: { project: string | null; plant: string | null; site: string | null };
  };
}

const s = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const ISSUES: readonly PinoutIssue[] = ['PROFILE_UNKNOWN', 'PROFILE_ARCHIVED', 'PINOUT_MISMATCH'];

/** Safe copy of one API entry (unknown shapes are dropped, never trusted). */
export function pickPending(raw: unknown): PendingDevice | null {
  const r = obj(raw);
  if (typeof r.id !== 'string' || typeof r.imei !== 'string' || !/^\d{15}$/.test(r.imei)) return null;
  const b = obj(r.board);
  const t = obj(r.token);
  const sc = obj(r.scope);
  const n = obj(sc.names);
  const issue = ISSUES.includes(b.issue as PinoutIssue) ? (b.issue as PinoutIssue) : null;
  return {
    id: r.id,
    status: r.status === 'APPROVED' || r.status === 'REJECTED' ? r.status : 'PENDING',
    imei: r.imei,
    macAddress: s(r.macAddress),
    simIccid: s(r.simIccid),
    macAlreadyRegistered: r.macAlreadyRegistered === true,
    board: {
      code: String(b.code ?? ''), hardwareRevision: String(b.hardwareRevision ?? ''), pinoutHash: String(b.pinoutHash ?? ''),
      // Valid only when the server says so AND reports no issue.
      valid: b.valid === true && !issue, issue: b.valid === true ? issue : issue ?? 'PROFILE_UNKNOWN',
      profileId: s(b.profileId), profileName: s(b.profileName), expectedPinoutHash: s(b.expectedPinoutHash),
    },
    firmwareVersion: s(r.firmwareVersion),
    firstSeenAt: s(r.firstSeenAt),
    lastSeenAt: s(r.lastSeenAt),
    attemptCount: typeof r.attemptCount === 'number' && r.attemptCount > 0 ? Math.floor(r.attemptCount) : 1,
    token: { id: s(t.id), name: s(t.name), tokenPrefix: s(t.tokenPrefix), state: s(t.state) ?? 'deleted' },
    scope: {
      projectId: s(sc.projectId), plantId: s(sc.plantId), siteId: s(sc.siteId),
      names: { project: s(n.project), plant: s(n.plant), site: s(n.site) },
    },
  };
}

/** Newest activity first (the server sorts the same way; kept stable for live merges). */
export function sortPending(list: PendingDevice[]): PendingDevice[] {
  const t = (p: PendingDevice) => (p.lastSeenAt ? Date.parse(p.lastSeenAt) || 0 : 0);
  return [...list].sort((a, b) => t(b) - t(a) || a.imei.localeCompare(b.imei));
}

/** "just now", "42 s ago", "5 min ago", "3 h ago", "2 d ago" — "—" when unknown. */
export function relativeTime(iso: string | null | undefined, now: number = Date.now()): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return '—';
  const sec = Math.floor((now - t) / 1000);
  if (sec < 10) return 'just now';   // includes small clock skew into the future
  if (sec < 60) return `${sec} s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.floor(h / 24)} d ago`;
}

/** Count badge text ("99+" above 99; null hides the badge). */
export const badgeText = (count: number): string | null => (count > 0 ? (count > 99 ? '99+' : String(count)) : null);

export interface BoardBadge { ok: boolean; label: string; detail: string }
/** Board revision cell: green check when the pinoutHash matches an active library profile, red warning otherwise. */
export function boardBadge(board: PendingDevice['board']): BoardBadge {
  const label = `${board.code || '?'} ${board.hardwareRevision || '?'}`.trim();
  if (board.valid) return { ok: true, label, detail: `Pinout matches the board library${board.profileName ? ` (${board.profileName})` : ''}.` };
  const detail = board.issue === 'PROFILE_ARCHIVED'
    ? 'This board revision is archived in the board pinout library. Re-activate it or flash firmware for an active revision.'
    : board.issue === 'PINOUT_MISMATCH'
      ? 'The firmware pin map does not match the library profile for this revision. Re-generate config.h from the library and re-flash.'
      : 'Unknown board revision. Add it to the board pinout library (SCADA › Provisioning) or flash firmware for a known revision.';
  return { ok: false, label, detail };
}

/** Why "Approve & Connect" is disabled (null = can approve). The server re-checks all of these. */
export function approveBlocker(p: PendingDevice): string | null {
  if (p.status !== 'PENDING') return `Already ${p.status.toLowerCase()}.`;
  if (!p.board.valid) return boardBadge(p.board).detail;
  if (p.token.state !== 'active') return `The batch token in this device's config.h is ${p.token.state}. Issue a new token and re-flash, or reject this device.`;
  if (p.macAlreadyRegistered) return 'This MAC address already belongs to another controller. Check for a cloned board, or reject.';
  return null;
}

export const shortTokenLabel = (t: PendingDevice['token']) => [t.name, t.tokenPrefix ? `${t.tokenPrefix}…` : null].filter(Boolean).join(' · ') || '—';
export const scopeText = (sc: PendingDevice['scope']) => [sc.names.project, sc.names.plant, sc.names.site].filter(Boolean).join(' › ') || 'Any project';

// ─── Approve form ─────────────────────────────────────────────────────────────

export interface ApproveFormValues {
  name: string;
  controllerId: string;
  projectId: string;
  plantId: string;
  siteId: string;
  apn: string;
  armMinutes: number;
}
export type ApproveErrors = Partial<Record<keyof ApproveFormValues, string>>;

/** The default Controller ID when none is typed (same as the backend). */
export const derivedControllerId = (imei: string) => `4G-${imei}`;

/** Start from the token's scope (the backend defaults to it and refuses anything outside it). */
export function approveDefaults(p: PendingDevice): ApproveFormValues {
  return {
    name: '', controllerId: '',
    projectId: p.scope.projectId ?? '', plantId: p.scope.plantId ?? '', siteId: p.scope.siteId ?? '',
    apn: '', armMinutes: APPROVE_ARM_DEFAULT_MINUTES,
  };
}

/** Levels fixed by the batch token's scope (locked in the form). */
export function scopeLocks(p: PendingDevice): { project: boolean; plant: boolean; site: boolean } {
  return { project: !!p.scope.projectId, plant: !!p.scope.plantId, site: !!p.scope.siteId };
}

export function validateApproveForm(v: ApproveFormValues): ApproveErrors {
  const e: ApproveErrors = {};
  const name = v.name.trim();
  if (!name) e.name = 'Controller name is required.';
  else if (name.length > 80) e.name = 'At most 80 characters.';
  const cid = v.controllerId.trim().toUpperCase();
  if (cid && !CONTROLLER_ID_PATTERN.test(cid)) e.controllerId = '2–40 characters: letters, digits, - and _, starting with a letter or digit.';
  if (v.apn.trim() && !APN_RULE.test(v.apn.trim())) e.apn = 'APN: letters, digits, . - _ (max 63).';
  if (v.plantId && !v.projectId) e.plantId = 'Choose a project first.';
  if (v.siteId && !v.plantId) e.siteId = 'Choose a plant first.';
  for (const k of ['projectId', 'plantId', 'siteId'] as const) if (v[k] && !OBJECT_ID.test(v[k])) e[k] = 'Invalid selection.';
  if (!Number.isInteger(v.armMinutes) || v.armMinutes < 1 || v.armMinutes > APPROVE_ARM_MAX_MINUTES) e.armMinutes = 'Arming window: 1–1440 minutes.';
  return e;
}

export interface ApprovePayload {
  name: string; controllerId?: string; projectId?: string; plantId?: string; siteId?: string; apn?: string; armMinutes: number;
}
/** Exactly what POST /api/controllers/pending/:id/approve accepts (strict schema: no extra keys). */
export function buildApprovePayload(v: ApproveFormValues): ApprovePayload {
  const out: ApprovePayload = { name: v.name.trim(), armMinutes: v.armMinutes };
  const cid = v.controllerId.trim().toUpperCase();
  if (cid) out.controllerId = cid;
  if (v.projectId) out.projectId = v.projectId;
  if (v.plantId) out.plantId = v.plantId;
  if (v.siteId) out.siteId = v.siteId;
  if (v.apn.trim()) out.apn = v.apn.trim();
  return out;
}

/** Reject body: an optional reason (≤ 300 characters). */
export function buildRejectPayload(reason: string): { reason?: string } {
  const r = reason.trim().slice(0, 300);
  return r ? { reason: r } : {};
}
