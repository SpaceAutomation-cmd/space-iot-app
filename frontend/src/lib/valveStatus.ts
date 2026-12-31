/**
 * What a manifold valve is shown as, and how long an ON may last. `currentStatus` alone is not enough:
 * a board that never reports leaves it at OFF while the valve may be ON.
 * Same rules as backend/src/utils/valveOnTime.ts (offIsConfirmed, MAX_ON).
 */
export const MAX_ON_MINUTES = 240;
export const DEFAULT_ON_MINUTES = 30;
/** Valve pins of a new manifold; mirrors backend manifoldController DEFAULT_VALVE_PINS. */
export const DEFAULT_VALVE_PINS = [25, 26, 27, 33];
/** Boot pins: a relay on them can stop the ESP32 from starting or switch during start-up. */
export const UNSAFE_VALVE_PINS = [12, 15];

export interface ValveOpState {
  currentStatus?: string;
  requestedStatus?: string;
  requestedAt?: string;
  reportedAt?: string;
  onSince?: string;
  offPendingSince?: string;
  offAlarmAt?: string;
  siteCheckedAt?: string;
}

export type ValveDisplay = 'ON' | 'OFF' | 'FAULT' | 'NOT_CONFIRMED' | 'CLOSED_ON_SITE';
export const VALVE_DISPLAY_LABEL: Record<ValveDisplay, string> = {
  ON: 'ON',
  OFF: 'OFF',
  FAULT: 'FAULT',
  NOT_CONFIRMED: 'Not confirmed',
  CLOSED_ON_SITE: 'Closed (checked on site)',
};

const ms = (v?: string) => (v ? new Date(v).getTime() || 0 : 0);

/** OFF only when the board reported it and no newer command is unanswered. */
export function valveDisplay(op?: ValveOpState | null): ValveDisplay {
  if (!op) return 'NOT_CONFIRMED';
  const checked = ms(op.siteCheckedAt);
  if (checked && !op.onSince && !op.offPendingSince && checked >= ms(op.reportedAt)) return 'CLOSED_ON_SITE';
  if (op.currentStatus === 'ON' || op.currentStatus === 'FAULT') {
    // OFF was sent and the board has said nothing since.
    if (op.offPendingSince && ms(op.reportedAt) <= ms(op.requestedAt)) return 'NOT_CONFIRMED';
    return op.currentStatus;
  }
  return op.currentStatus === 'OFF' && op.reportedAt && !op.onSince && !op.offPendingSince ? 'OFF' : 'NOT_CONFIRMED';
}

export const valveLabel = (op?: ValveOpState | null) => VALVE_DISPLAY_LABEL[valveDisplay(op)];

/** An OFF the board has not confirmed for a while: offer "Checked on site, valve is closed". */
export const offOverdue = (op?: ValveOpState | null, now = Date.now()) =>
  !!op?.offPendingSince && (!!op.offAlarmAt || now - ms(op.offPendingSince) >= 30_000);

export interface NamedValve { valveNumber: number; position?: { zone?: string } }
/** "Valve 2 (North field)". The zone is the name the user gave the valve. */
export function valveName(v: NamedValve): string {
  const zone = v.position?.zone?.trim();
  return zone && zone !== `Valve ${v.valveNumber}` ? `Valve ${v.valveNumber} (${zone})` : `Valve ${v.valveNumber}`;
}

/** Minutes typed in the ON dialog → seconds, or the reason they are not accepted. */
export function parseOnMinutes(text: string): { sec: number } | { error: string } {
  const n = Number(text);
  if (!text.trim() || !Number.isInteger(n) || n < 1 || n > MAX_ON_MINUTES) {
    return { error: `Enter whole minutes from 1 to ${MAX_ON_MINUTES} (4 hours).` };
  }
  return { sec: n * 60 };
}

/** The server's own reason of a refused request. */
export async function serverReason(res: Response, fallback: string): Promise<string> {
  const body = await res.json().catch(() => null) as { message?: unknown; error?: unknown } | null;
  for (const text of [body?.message, body?.error]) if (typeof text === 'string' && text.trim()) return text;
  return `${fallback} (HTTP ${res.status})`;
}
