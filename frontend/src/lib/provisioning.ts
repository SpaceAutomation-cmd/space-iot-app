/**
 * Fleet commissioning — provisioning status helpers (PURE). Mirrors backend
 * services/provisioning.ts. Roles: arming, reset, tokens, board profile edits and bulk import are
 * for super_admin / admin / engineer (backend-enforced).
 */
export const PROVISIONING_STATUSES = ['UNPROVISIONED', 'ARMED', 'PROVISIONED', 'REPROVISION_ARMED', 'REVOKED'] as const;
export type ProvisioningStatus = (typeof PROVISIONING_STATUSES)[number];
export const PROVISIONING_ROLES = ['super_admin', 'admin', 'engineer'] as const;
export const canManageProvisioning = (role: string | null | undefined) => !!role && (PROVISIONING_ROLES as readonly string[]).includes(role);
export const ARM_MAX_MINUTES = 1440;
/**
 * Quick register / Plug & Approve: a new controller is armed for 24 h by default, so a flashed
 * device bootstraps on first boot. Mirrors backend AUTO_ARM_DEFAULT_MIN (bulk CSV: blank = 24 h).
 */
export const AUTO_ARM_DEFAULT_MINUTES = ARM_MAX_MINUTES;
export const AUTO_ARM_LABEL = 'Auto-arm for 24 hours';
/** MAC / ICCID are trust-on-first-use: empty at registration, captured and locked at first bootstrap. */
export const TOFU_IDENTITY_HINT = 'Optional — auto-locked on first boot';

/**
 * Registration payload plus the arming window. Only engineering roles may arm (the backend
 * refuses others with 403 ARMING_NOT_PERMITTED), so other roles never send armMinutes.
 */
export function withAutoArm<T extends Record<string, unknown>>(payload: T, role: string | null | undefined, autoArm: boolean): T & { armMinutes?: number } {
  return autoArm && canManageProvisioning(role) ? { ...payload, armMinutes: AUTO_ARM_DEFAULT_MINUTES } : payload;
}

export const STATUS_INFO: Record<ProvisioningStatus, { label: string; tone: 'muted' | 'info' | 'success' | 'warning' | 'danger'; hint: string }> = {
  UNPROVISIONED: { label: 'Unprovisioned', tone: 'muted', hint: 'No credentials yet. Arm it for zero-touch, or issue credentials manually.' },
  ARMED: { label: 'Armed', tone: 'info', hint: 'Waiting for the device to bootstrap within the arming window.' },
  PROVISIONED: { label: 'Provisioned', tone: 'success', hint: 'Credentials issued.' },
  REPROVISION_ARMED: { label: 'Re-provision armed', tone: 'warning', hint: 'Old credentials revoked; waiting for the device to bootstrap again.' },
  REVOKED: { label: 'Revoked', tone: 'danger', hint: 'Credentials revoked; the controller cannot connect.' },
};

export function effectiveStatus(c: { provisioningStatus?: string | null; credentialsIssuedAt?: string | null } | null | undefined): ProvisioningStatus {
  const s = c?.provisioningStatus;
  return (PROVISIONING_STATUSES as readonly string[]).includes(s ?? '') ? (s as ProvisioningStatus) : c?.credentialsIssuedAt ? 'PROVISIONED' : 'UNPROVISIONED';
}

/** Minutes left in the arming window (0 = closed / not armed). */
export function armedMinutesLeft(status: ProvisioningStatus, until: string | null | undefined, now: number = Date.now()): number {
  if (status !== 'ARMED' && status !== 'REPROVISION_ARMED') return 0;
  const t = until ? Date.parse(until) : NaN;
  return Number.isFinite(t) && t > now ? Math.ceil((t - now) / 60_000) : 0;
}

/** Normalized MAC ("AA:BB:…") or null — same rule as the backend. */
export function normalizeMac(raw: string): string | null {
  const hex = raw.trim().replace(/[:\-.\s]/g, '').toUpperCase();
  if (!/^[0-9A-F]{12}$/.test(hex) || hex === '000000000000' || hex === 'FFFFFFFFFFFF') return null;
  return hex.match(/.{2}/g)!.join(':');
}
export function normalizeIccid(raw: string): string | null {
  const v = raw.trim().replace(/\s/g, '').toUpperCase().replace(/F$/, '');
  return /^\d{18,22}$/.test(v) ? v : null;
}
export const APN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.\-_]{0,62}$/;
