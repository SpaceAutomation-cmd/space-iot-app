/**
 * 4G controller link-state helpers — PURE (no imports, no I/O) so they can be unit-tested
 * with Node's built-in test runner.
 *
 * DEFAULT_THRESHOLDS mirrors backend/src/services/controllerProtocol.ts — keep in sync.
 * At runtime the page prefers the `thresholds` object returned by GET /api/controllers.
 *
 * Clock-skew safety: link state is derived from the backend-reported telemetry AGE plus a
 * local monotonic clock, never from comparing the browser's wall clock with server times.
 */

export type ControllerLinkState = 'provisioning' | 'live' | 'stale' | 'offline';

export interface ControllerThresholds {
  liveMaxAgeMs: number;
  offlineAfterMs: number;
  /** Analog output range reported by the backend (prototype ESP32 DAC: 0–3.3 V). */
  aoMinV: number;
  aoMaxV: number;
}

export const DEFAULT_THRESHOLDS: ControllerThresholds = {
  liveMaxAgeMs: 6_000,
  offlineAfterMs: 30_000,
  aoMinV: 0,
  aoMaxV: 3.3,
};

/** Copy only the display thresholds from an API response; fall back to defaults. */
export function pickThresholds(raw: unknown): ControllerThresholds {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const num = (k: keyof ControllerThresholds) =>
    typeof r[k] === 'number' && Number.isFinite(r[k] as number) ? (r[k] as number) : DEFAULT_THRESHOLDS[k];
  const t = { liveMaxAgeMs: num('liveMaxAgeMs'), offlineAfterMs: num('offlineAfterMs'), aoMinV: num('aoMinV'), aoMaxV: num('aoMaxV') };
  return t.aoMaxV > t.aoMinV ? t : { ...t, aoMinV: DEFAULT_THRESHOLDS.aoMinV, aoMaxV: DEFAULT_THRESHOLDS.aoMaxV };
}

/** Telemetry age anchored to a local monotonic timestamp (performance.now()). */
export interface AgeAnchor {
  /** Backend-reported age of the last telemetry at the moment `anchorMono` was taken. */
  ageMs: number;
  /** Local monotonic time (ms) when the age was observed. */
  anchorMono: number;
}

export function currentAgeMs(anchor: AgeAnchor | null, nowMono: number): number | null {
  if (!anchor) return null;
  return Math.max(0, anchor.ageMs + (nowMono - anchor.anchorMono));
}

export function linkStateFromAge(ageMs: number | null, t: ControllerThresholds = DEFAULT_THRESHOLDS): ControllerLinkState {
  if (ageMs === null || !Number.isFinite(ageMs)) return 'provisioning';
  if (ageMs <= t.liveMaxAgeMs) return 'live';
  if (ageMs <= t.offlineAfterMs) return 'stale';
  return 'offline';
}

export interface LinkCounts {
  total: number;
  live: number;
  stale: number;
  offline: number;
  provisioning: number;
}

export function countLinkStates(states: ControllerLinkState[]): LinkCounts {
  const counts: LinkCounts = { total: states.length, live: 0, stale: 0, offline: 0, provisioning: 0 };
  for (const s of states) counts[s] += 1;
  return counts;
}

/** "12 s ago", "4 min ago", "3 h ago", "2 d ago"; null → "Never". */
export function formatAge(ageMs: number | null): string {
  if (ageMs === null) return 'Never';
  const s = Math.floor(ageMs / 1000);
  if (s < 5) return 'Just now';
  if (s < 60) return `${s} s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.floor(h / 24)} d ago`;
}

/** Uptime seconds → "3d 4h", "5h 12m", "7m 03s", "42s". Non-finite/negative → null. */
export function formatUptime(seconds: number | null | undefined): string | null {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return null;
  const s = Math.floor(seconds);
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3_600);
  const m = Math.floor((s % 3_600) / 60);
  const sec = s % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${String(sec).padStart(2, '0')}s`;
  return `${sec}s`;
}

/**
 * Signal text only from values the firmware actually reported (none today).
 * rssi_dbm preferred; CSQ 99 means "unknown" per 3GPP and is treated as not reported.
 */
export function formatSignal(signal: { rssiDbm?: number; csq?: number } | undefined): string | null {
  if (!signal) return null;
  if (typeof signal.rssiDbm === 'number' && Number.isFinite(signal.rssiDbm)) return `${signal.rssiDbm} dBm`;
  if (typeof signal.csq === 'number' && signal.csq >= 0 && signal.csq <= 31) return `CSQ ${signal.csq}`;
  return null;
}

/** Case-insensitive match on controller name or controller ID. */
export function matchesSearch(name: string | undefined, controllerId: string | undefined, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (name ?? '').toLowerCase().includes(q) || (controllerId ?? '').toLowerCase().includes(q);
}

// ─── Detail page helpers (Stage D2) ─────────────────────────────────────────

/** Volts with fixed decimals; non-finite → null (rendered as "—", never invented). */
export function formatVolts(v: number | null | undefined, decimals: number): string | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return `${v.toFixed(decimals)} V`;
}

export type HistoryRangeKey = '1h' | '6h' | '24h';
export const HISTORY_RANGES: Record<HistoryRangeKey, { label: string; ms: number }> = {
  '1h': { label: '1 hour', ms: 3_600_000 },
  '6h': { label: '6 hours', ms: 6 * 3_600_000 },
  '24h': { label: '24 hours', ms: 24 * 3_600_000 },
};

/** Backend history interval sample period (backend HISTORY_INTERVAL_MS) and gap rule. */
export const HISTORY_SAMPLE_INTERVAL_MS = 60_000;
export const HISTORY_GAP_MS = 2 * HISTORY_SAMPLE_INTERVAL_MS;
/** Backend merges change-triggered samples within this window (HISTORY_MIN_CHANGE_GAP_MS). */
export const HISTORY_CHANGE_MERGE_MS = 5_000;

export interface HistorySample {
  t: number;          // epoch ms (server time of the sample)
  di: boolean[];
  do: boolean[];
  aiV: number[];
  aoV: number[];
}

export interface AiPoint {
  t: number;
  ai1: number | null;
  ai2: number | null;
}

const finiteOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * AI series for charting. Input in any order; output ascending. Where two consecutive samples
 * are more than `gapMs` apart a null point is inserted so the line BREAKS instead of
 * interpolating across missing data.
 */
export function buildAiSeries(samples: HistorySample[], gapMs: number = HISTORY_GAP_MS): AiPoint[] {
  const sorted = [...samples].sort((a, b) => a.t - b.t);
  const out: AiPoint[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i];
    if (i > 0 && s.t - sorted[i - 1].t > gapMs) {
      out.push({ t: sorted[i - 1].t + 1, ai1: null, ai2: null });
    }
    out.push({ t: s.t, ai1: finiteOrNull(s.aiV?.[0]), ai2: finiteOrNull(s.aiV?.[1]) });
  }
  return out;
}

/** True when the point at `index` has no non-null neighbour for `key` (isolated sample). */
export function isIsolatedPoint(points: AiPoint[], index: number, key: 'ai1' | 'ai2'): boolean {
  const here = points[index]?.[key];
  if (here === null || here === undefined) return false;
  const prev = index > 0 ? points[index - 1][key] : null;
  const next = index < points.length - 1 ? points[index + 1][key] : null;
  return prev === null && next === null;
}

export interface StateSegment {
  start: number;
  end: number;
  /** true/false = reported state, null = no data (gap). */
  value: boolean | null;
}

/**
 * Step segments for one digital channel across [rangeStart, rangeEnd].
 * A sample's state holds until the next sample if that arrives within `gapMs`; otherwise it
 * holds for one sample interval and the remainder is a gap. Time before the first sample and
 * after the last sample's validity is a gap. Adjacent equal segments are merged.
 */
export function buildStepSegments(
  samples: HistorySample[],
  channel: { kind: 'di' | 'do'; index: number },
  rangeStart: number,
  rangeEnd: number,
  gapMs: number = HISTORY_GAP_MS,
  holdMs: number = HISTORY_SAMPLE_INTERVAL_MS
): StateSegment[] {
  const sorted = [...samples].filter((s) => s.t <= rangeEnd).sort((a, b) => a.t - b.t);
  const raw: StateSegment[] = [];
  let cursor = rangeStart;
  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i];
    const v = s[channel.kind]?.[channel.index];
    const value = typeof v === 'boolean' ? v : null;
    const next = sorted[i + 1];
    const validUntil = next && next.t - s.t <= gapMs ? next.t : s.t + holdMs;
    const start = Math.max(s.t, rangeStart);
    const end = Math.min(validUntil, rangeEnd);
    if (end <= rangeStart) continue;
    if (start > cursor) raw.push({ start: cursor, end: start, value: null });
    if (end > start) raw.push({ start, end, value });
    cursor = Math.max(cursor, end);
  }
  if (cursor < rangeEnd) raw.push({ start: cursor, end: rangeEnd, value: null });

  const merged: StateSegment[] = [];
  for (const seg of raw) {
    const last = merged[merged.length - 1];
    if (last && last.value === seg.value && last.end === seg.start) last.end = seg.end;
    else merged.push({ ...seg });
  }
  return merged;
}

/** Append to a capped live buffer, ignoring duplicate timestamps. Returns a new array. */
export function appendLivePoint<T extends { t: number }>(buffer: T[], point: T, maxPoints: number): T[] {
  if (buffer.length && buffer[buffer.length - 1].t >= point.t) return buffer;
  const next = [...buffer, point];
  return next.length > maxPoints ? next.slice(next.length - maxPoints) : next;
}

/**
 * Age of the last detected restart, computed only from SERVER timestamps (skew-free):
 * (lastTelemetryAt − lastRebootDetectedAt) + telemetryAgeMs.
 */
export function restartAgeFromSnapshot(
  lastTelemetryAt: string | null | undefined,
  telemetryAgeMs: number | null | undefined,
  lastRebootDetectedAt: string | null | undefined
): number | null {
  if (!lastTelemetryAt || !lastRebootDetectedAt || typeof telemetryAgeMs !== 'number') return null;
  const lt = Date.parse(lastTelemetryAt), rb = Date.parse(lastRebootDetectedAt);
  if (!Number.isFinite(lt) || !Number.isFinite(rb)) return null;
  return Math.max(0, lt - rb) + Math.max(0, telemetryAgeMs);
}

export const RESTART_BANNER_WINDOW_MS = 3_600_000;

/** Map an HTTP status (or network failure) to a user-facing message. */
export function describeApiError(status: number | null): string {
  if (status === null) return 'Cannot reach the server. Check your connection and try again.';
  if (status === 401) return 'Your session has expired. Please sign in again.';
  if (status === 403) return 'You do not have permission to view 4G controllers.';
  if (status === 404) return 'The 4G controller service is not available on this server.';
  if (status === 429) return 'Too many requests. Please wait a moment and try again.';
  if (status >= 500) return 'The server had a problem loading controllers. Please try again.';
  return `Unexpected response from the server (HTTP ${status}).`;
}
