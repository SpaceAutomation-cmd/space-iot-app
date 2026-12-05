/**
 * Engineering-unit trend series for 4G controller analog inputs (Phase 2A) — PURE helpers.
 *
 * Telemetry history stores raw terminal volts. Each AI series is converted with the channel's
 * configured linear scaling (same formula as the analog panel and the backend alarm engine) and
 * labelled with its tag and engineering unit, e.g. "Header Pressure (bar)". A channel with no
 * scaling is plotted in volts and labelled so ("AI1 (V — unconfigured)"); values are never
 * invented and missing data breaks the line instead of being interpolated.
 */
import { AI_LIMIT_KEYS, AI_LIMIT_LABELS, type AiChannel, hasScaling, scaleAiValue } from './controllerChannels';
import { HISTORY_GAP_MS, type HistorySample } from './controllerStatus';

export interface TrendThreshold {
  /** 'LL' | 'L' | 'H' | 'HH' */
  short: string;
  value: number;
  /** Alarm evaluation is switched on for this channel. */
  enabled: boolean;
}

export interface TrendSeries {
  /** Recharts data key: 'ai1', 'ai2', … */
  key: string;
  index: number;
  code: string;            // 'AI1'
  label: string;           // 'Header Pressure (bar)' | 'AI1 (V — unconfigured)'
  unit: string;            // engineering unit ('' when scaled without a unit), 'V' when unscaled
  scaled: boolean;
  configured: boolean;     // a tag or scaling exists
  decimals: number;
  thresholds: TrendThreshold[];
}

/** Legend / tooltip label for one AI channel. */
export function aiSeriesLabel(index: number, c: AiChannel | undefined): { label: string; unit: string; scaled: boolean; configured: boolean } {
  const code = `AI${index + 1}`;
  const tag = c?.tag?.trim() || '';
  if (hasScaling(c)) {
    const unit = c.unit?.trim() || '';
    return { label: `${tag || code}${unit ? ` (${unit})` : ''}`, unit, scaled: true, configured: true };
  }
  if (tag) return { label: `${tag} (V — unscaled)`, unit: 'V', scaled: false, configured: true };
  return { label: `${code} (V — unconfigured)`, unit: 'V', scaled: false, configured: false };
}

/** One series descriptor per AI channel, including any configured alarm limits. */
export function buildTrendSeries(channels: AiChannel[] | undefined, count: number): TrendSeries[] {
  return Array.from({ length: Math.max(0, count) }, (_, index) => {
    const c = channels?.[index];
    const { label, unit, scaled, configured } = aiSeriesLabel(index, c);
    const thresholds: TrendThreshold[] = [];
    for (const k of AI_LIMIT_KEYS) {
      const v = c?.[k];
      if (typeof v === 'number' && Number.isFinite(v)) thresholds.push({ short: AI_LIMIT_LABELS[k].short, value: v, enabled: c?.alarmsEnabled === true });
    }
    return {
      key: `ai${index + 1}`, index, code: `AI${index + 1}`, label, unit, scaled, configured,
      decimals: scaled ? (typeof c?.decimals === 'number' ? c.decimals : 2) : 3,
      thresholds,
    };
  });
}

export type TrendPoint = { t: number } & Record<string, number | null>;

/**
 * Engineering-unit points for charting. Input in any order; output ascending. Where consecutive
 * samples are more than `gapMs` apart a null point is inserted so every line BREAKS.
 */
export function buildEngineeringSeries(
  samples: Array<Pick<HistorySample, 't' | 'aiV'>>,
  channels: AiChannel[] | undefined,
  count: number,
  gapMs: number = HISTORY_GAP_MS,
): TrendPoint[] {
  const sorted = [...samples].sort((a, b) => a.t - b.t);
  const keys = Array.from({ length: Math.max(0, count) }, (_, i) => `ai${i + 1}`);
  const out: TrendPoint[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i];
    if (i > 0 && s.t - sorted[i - 1].t > gapMs) {
      const gap = { t: sorted[i - 1].t + 1 } as TrendPoint;
      for (const k of keys) gap[k] = null;
      out.push(gap);
    }
    const p = { t: s.t } as TrendPoint;
    keys.forEach((k, idx) => { p[k] = scaleAiValue(s.aiV?.[idx], channels?.[idx]); });
    out.push(p);
  }
  return out;
}

/** True when the point at `index` has no non-null neighbour for `key` (isolated sample). */
export function isIsolatedTrendPoint(points: TrendPoint[], index: number, key: string): boolean {
  const here = points[index]?.[key];
  if (here === null || here === undefined) return false;
  const prev = index > 0 ? points[index - 1][key] : null;
  const next = index < points.length - 1 ? points[index + 1][key] : null;
  return (prev === null || prev === undefined) && (next === null || next === undefined);
}

/**
 * Y-axis assignment for the visible series: the first unit goes on the left axis, a second
 * different unit on the right. A third unit cannot share an axis honestly, so `mixed` is set and
 * the left axis carries no unit label.
 */
export function assignAxes(visible: TrendSeries[]): { axisOf: Record<string, 'left' | 'right'>; leftUnit: string | null; rightUnit: string | null; mixed: boolean } {
  const units: string[] = [];
  for (const s of visible) if (!units.includes(s.unit)) units.push(s.unit);
  const axisOf: Record<string, 'left' | 'right'> = {};
  for (const s of visible) axisOf[s.key] = units.length === 2 && s.unit === units[1] ? 'right' : 'left';
  return {
    axisOf,
    leftUnit: units.length >= 1 && units.length <= 2 ? units[0] : null,
    rightUnit: units.length === 2 ? units[1] : null,
    mixed: units.length > 2,
  };
}
