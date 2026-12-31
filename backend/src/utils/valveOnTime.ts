/**
 * How long a manifold valve has been ON, and when it must go OFF (audit N-01). Pure functions, shared
 * by services/valveCommands.ts and the read-only pre-deploy report (scripts/listLongOnValves.ts).
 */

/** MAX_ON: a manifold valve never stays ON longer than this without a break: 4 hours. */
export const MAX_VALVE_DURATION_S = 14_400;
export const MAX_VALVE_ON_MS = MAX_VALVE_DURATION_S * 1000;
/** A status message received sooner than this after an OFF may still describe the valve before that OFF. */
export const OFF_STATUS_SETTLE_MS = 2_000;

type Time = Date | string | number | null;
/** The parts of a valve's `operationalData` that decide when it must go OFF (models/Valve.ts). */
export interface ValveOpState {
  currentStatus?: string;
  requestedStatus?: string | null;
  requestedAt?: Time;
  reportedStatus?: string | null;
  reportedAt?: Time;
  lastCommand?: { action?: string; timestamp?: Time; issuedBy?: unknown } | null;
  autoOffAt?: Time;
  onSince?: Time;
  offPendingSince?: Time;
  offAttempts?: number | null;
  offRetryAt?: Time;
  offAlarmAt?: Time;
  siteCheckedAt?: Time;
}
type Op = ValveOpState | null | undefined;

const ms = (v: Time | undefined): number | undefined => {
  if (v === undefined || v === null) return undefined;
  const t = new Date(v).getTime();
  return Number.isNaN(t) ? undefined : t;
};

/**
 * True unless the valve is known to be OFF. A valve that was sent ON counts as possibly ON until the
 * device confirms an OFF, because older firmware may never report anything.
 */
export function mayBeOn(op: Op): boolean {
  if (!op) return false;
  const checked = ms(op.siteCheckedAt) ?? -1;   // someone saw it closed; only what came later counts
  const reportedAt = ms(op.reportedAt) ?? 0;
  if ((op.currentStatus === 'ON' || op.currentStatus === 'FAULT') && reportedAt > checked) return true;   // FAULT leaves the relay on
  if (op.onSince) return true;
  // Records from before `requestedStatus` existed carry only lastCommand.
  const requested = op.requestedStatus ?? op.lastCommand?.action;
  const requestedAt = ms(op.requestedStatus ? op.requestedAt : op.lastCommand?.timestamp) ?? 0;
  if (requested !== 'ON' || requestedAt <= checked) return false;
  return !(op.reportedStatus === 'OFF' && reportedAt > requestedAt);
}

/** Start of the ON period a new ON command would continue, or undefined when it starts a new one. */
export function continuingOnSince(op: Op): number | undefined {
  if (!op || !mayBeOn(op)) return undefined;
  if (op.offPendingSince && (op.offAttempts ?? 0) > 0) {
    // An OFF was sent since. It ended the period unless the device still reports the valve as energised.
    const stillOn = (op.reportedStatus === 'ON' || op.reportedStatus === 'FAULT')
      && (ms(op.reportedAt) ?? 0) > (ms(op.requestedAt) ?? 0) + OFF_STATUS_SETTLE_MS;
    if (!stillOn) return undefined;
  }
  const since = knownOnSince(op);
  // "Checked on site, valve is closed" ended the earlier ON period.
  return since === undefined ? undefined : Math.max(since, ms(op.siteCheckedAt) ?? 0);
}

/** False while an OFF is only assumed: the board never reported it, or a newer ON / OFF is unanswered. */
export function offIsConfirmed(op: Op): boolean {
  return op?.currentStatus === 'OFF' && !!op.reportedAt && !op.onSince && !op.offPendingSince;
}

/** Start of the current ON period: tracked, else the last ON command, else (`lastOnCommandAt`) the history. */
export function knownOnSince(op: Op, lastOnCommandAt?: Time): number | undefined {
  return ms(op?.onSince)
    ?? (op?.lastCommand?.action === 'ON' ? ms(op.lastCommand.timestamp) : undefined)
    ?? ms(lastOnCommandAt);
}

/** The last command was OFF, yet the board reports the valve energised: nobody asked for that, so OFF is due now. */
export function reportedOnAfterOff(op: Op): boolean {
  return op?.requestedStatus === 'OFF' && (op.currentStatus === 'ON' || op.currentStatus === 'FAULT');
}

/** ON (or possibly ON) with neither a stored OFF time nor an OFF under way: the server must set one. */
export function needsOffTime(op: Op): boolean {
  return mayBeOn(op) && !op?.autoOffAt && !op?.offPendingSince;
}
