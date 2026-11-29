/**
 * 4G controller command lifecycle (read-only display) — PURE helpers, no imports, unit-testable.
 * Mirrors backend publicCommand(). Only the fields named here are copied from API/socket data.
 *
 * Meaning of states (never overstated in the UI):
 *   SENT          the backend handed the command to the broker — not delivered, not executed
 *   ACKNOWLEDGED  firmware v2 accepted the command ID and wrote the output — not yet observed
 *   CONFIRMED     later telemetry reported the requested state
 */

export const COMMAND_STATUS_LABELS: Record<string, { label: string; tone: 'neutral' | 'progress' | 'success' | 'warning' | 'danger'; description: string }> = {
  PENDING:      { label: 'Pending', tone: 'progress', description: 'Created; not yet handed to the broker' },
  SENT:         { label: 'Sent', tone: 'progress', description: 'Handed to the MQTT broker; delivery and execution not yet known' },
  ACKNOWLEDGED: { label: 'Acknowledged', tone: 'progress', description: 'Controller accepted the command and wrote the output; waiting for telemetry to confirm' },
  CONFIRMED:    { label: 'Confirmed', tone: 'success', description: 'Telemetry reported the requested output state' },
  REJECTED:     { label: 'Rejected', tone: 'danger', description: 'Controller refused the command' },
  TIMEOUT:      { label: 'Timed out', tone: 'warning', description: 'No confirmation within the timeout; the output state is shown by telemetry' },
  FAILED:       { label: 'Failed', tone: 'danger', description: 'Not delivered (broker unavailable, publish error or controller restart)' },
  SUPERSEDED:   { label: 'Superseded', tone: 'neutral', description: 'Replaced by a newer command on the same channel' },
  CANCELLED:    { label: 'Cancelled', tone: 'neutral', description: 'Cancelled (controller removed)' },
};

export interface ControllerCommandView {
  commandId: string;
  channel: string;
  requestedValue: number;
  status: string;
  protocolVersion: number;
  failureReason: string | null;
  rejectCode: string | null;
  createdAt: string | null;
  sentAt: string | null;
  ackedAt: string | null;
  resolvedAt: string | null;
}

const CHANNEL = /^(DO[1-4]|AO[12])$/;
const CODE = /^[a-z0-9_]{1,32}$/;
const iso = (v: unknown): string | null => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null);

/** Safe copy of a backend command. Returns null for anything malformed. */
export function pickCommand(raw: unknown): ControllerCommandView | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  if (typeof c.commandId !== 'string' || c.commandId.length > 64) return null;
  if (typeof c.channel !== 'string' || !CHANNEL.test(c.channel)) return null;
  if (typeof c.status !== 'string' || !Object.prototype.hasOwnProperty.call(COMMAND_STATUS_LABELS, c.status)) return null;
  if (typeof c.requestedValue !== 'number' || !Number.isFinite(c.requestedValue)) return null;
  return {
    commandId: c.commandId,
    channel: c.channel,
    requestedValue: c.requestedValue,
    status: c.status,
    protocolVersion: c.protocolVersion === 2 ? 2 : 1,
    failureReason: typeof c.failureReason === 'string' && CODE.test(c.failureReason) ? c.failureReason : null,
    rejectCode: typeof c.rejectCode === 'string' && CODE.test(c.rejectCode) ? c.rejectCode : null,
    createdAt: iso(c.createdAt),
    sentAt: iso(c.sentAt),
    ackedAt: iso(c.ackedAt),
    resolvedAt: iso(c.resolvedAt),
  };
}

/** Insert or replace by commandId, newest first, bounded. Never resurrects a resolved status. */
export function upsertCommand(list: ControllerCommandView[], cmd: ControllerCommandView, max = 50): ControllerCommandView[] {
  const others = list.filter((c) => c.commandId !== cmd.commandId);
  const next = [cmd, ...others];
  next.sort((a, b) => (Date.parse(b.createdAt ?? '') || 0) - (Date.parse(a.createdAt ?? '') || 0));
  return next.slice(0, max);
}

export function formatCommandValue(channel: string, value: number): string {
  return channel.startsWith('DO') ? (value === 1 ? 'ON' : 'OFF') : `${value.toFixed(2)} V`;
}

export function describeAckSupport(protocolVersion: number | null | undefined): string {
  return protocolVersion === 2
    ? 'Supported — firmware acknowledges each command ID'
    : 'Not supported by this firmware — confirmation by telemetry only';
}
