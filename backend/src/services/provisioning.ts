/**
 * Zero-touch provisioning helpers (Fleet commissioning) — PURE apart from crypto.
 *
 * No global fleet secret exists: a device bootstraps only with a scoped, expiring, use-limited,
 * revocable batch token AND only while its controller record is explicitly ARMED (time window),
 * AND only if its IMEI (+ MAC / ICCID when stored) and board pinout hash match the record.
 */
import crypto from 'crypto';
import type { ProvisioningStatus } from '../models/NetworkDevice';

export const TOKEN_PREFIX = 'spt_';
export const TOKEN_REGEX = /^spt_[A-Za-z0-9_-]{43}$/;
export const TOKEN_MIN_TTL_MS = 5 * 60_000;
export const TOKEN_MAX_TTL_MS = 7 * 86_400_000;
export const TOKEN_MAX_USES = 1000;
export const ARM_DEFAULT_MIN = 30;
export const ARM_MAX_MIN = 24 * 60;
/**
 * Default arming window for new zero-touch controllers (Plug & Approve, bulk CSV rows without
 * armMinutes, and the UI's "Auto-arm for 24 hours"): the unit can be powered on any time that day.
 */
export const AUTO_ARM_DEFAULT_MIN = ARM_MAX_MIN;

// ─── Plug & Approve pending inbox ─────────────────────────────────────────────
/** Pending entries are deleted this long after the device was last seen (TTL index). */
export const PENDING_TTL_DAYS = 7;
/** Flood caps: open (PENDING) entries per batch token and per token owner. */
export const PENDING_MAX_PER_TOKEN = 100;
export const PENDING_MAX_PER_OWNER = 500;
/** Socket.IO room for engineering users; events carry no device data (clients refetch, scoped). */
export const PENDING_INBOX_ROOM = 'provisioning:pending-inbox';
export const PENDING_INBOX_EVENT = 'pendingControllersChanged';
/** Controller ID given to an approved device when the approver leaves it blank (IMEI-derived, unique). */
export const derivedAssetId = (imei: string) => `4G-${imei}`;

export const hashProvisioningToken = (raw: string) => `sha256:${crypto.createHash('sha256').update(raw, 'utf8').digest('hex')}`;

/** New batch token: 32 random bytes; the raw value is returned once, only the hash is stored. */
export function generateProvisioningToken(): { raw: string; hash: string; prefix: string } {
  const raw = `${TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
  return { raw, hash: hashProvisioningToken(raw), prefix: raw.slice(0, 10) };
}

/** Constant-time equality of two stored-format hashes. */
export function sameHash(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/**
 * Status of a controller record, including ones created before fleet commissioning:
 * no stored status → PROVISIONED when credentials were ever issued, else UNPROVISIONED.
 */
export function effectiveProvisioningStatus(c: { provisioningStatus?: string | null; credentialsIssuedAt?: unknown } | null | undefined): ProvisioningStatus {
  const s = c?.provisioningStatus;
  if (s === 'UNPROVISIONED' || s === 'ARMED' || s === 'PROVISIONED' || s === 'REPROVISION_ARMED' || s === 'REVOKED') return s;
  return c?.credentialsIssuedAt ? 'PROVISIONED' : 'UNPROVISIONED';
}

export const isArmed = (c: { provisioningStatus?: string | null; provisioningArmedUntil?: unknown }, now: number): boolean =>
  (c.provisioningStatus === 'ARMED' || c.provisioningStatus === 'REPROVISION_ARMED')
  && !!c.provisioningArmedUntil && new Date(c.provisioningArmedUntil as string).getTime() > now;

/** Arming window in minutes: integer 1–1440, default 30. Null when invalid. */
export function armMinutes(raw: unknown, fallback = ARM_DEFAULT_MIN): number | null {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= ARM_MAX_MIN ? n : null;
}

/** Broker endpoint handed to bootstrapped devices (CONTROLLER_MQTT_PUBLIC_HOST / _PORT); null = use firmware default. */
export function publicMqttEndpoint(env: NodeJS.ProcessEnv = process.env): { host: string | null; port: number | null } {
  const host = env.CONTROLLER_MQTT_PUBLIC_HOST?.trim() || null;
  const port = Number(env.CONTROLLER_MQTT_PUBLIC_PORT);
  return { host, port: Number.isInteger(port) && port > 0 && port < 65536 ? port : null };
}
