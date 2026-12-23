// Phase 2B trend helpers (pure): ranges, Pump House presets, series colours, chart scaling and the
// conversion of /trends buckets to chart points. Covered by tests/phase2b.test.tsx.
import { A } from './pumpHouse';
import type { PlcTag, TrendBucket, TrendSeries } from './types';
import { isVidcRegistry, VIDC_TREND_PRESETS } from './vidc';

export type TrendRange = '15m' | '1h' | '6h' | '24h' | '7d';
export const TREND_RANGES: { key: TrendRange; label: string; ms: number }[] = [
  { key: '15m', label: '15 min', ms: 15 * 60_000 },
  { key: '1h', label: '1 h', ms: 3_600_000 },
  { key: '6h', label: '6 h', ms: 6 * 3_600_000 },
  { key: '24h', label: '24 h', ms: 24 * 3_600_000 },
  { key: '7d', label: '7 days', ms: 7 * 24 * 3_600_000 },
];
export const MAX_TREND_SERIES = 6;

export const TREND_PRESETS: { key: string; label: string; aliases: string[] }[] = [
  { key: 'sump-flow', label: 'Sump Level & Flow', aliases: [A.sumpLevel, A.flow] },
  { key: 'pressure-currents', label: 'Pressure & Currents', aliases: [A.pressure, A.p1Current, A.p2Current, A.p3Current] },
];

export type TrendPreset = (typeof TREND_PRESETS)[number];

/** Quick presets for a project: the VIDC set when it has VIDC tags (Phase 3A), the PH-01 Pump House set otherwise. */
export function presetsFor(registry: Record<string, PlcTag>): TrendPreset[] {
  return isVidcRegistry(registry) ? VIDC_TREND_PRESETS : TREND_PRESETS;
}

/** Distinct on the dark HMI background and for common colour-vision deficiencies (blue / orange first). */
export const SERIES_COLORS = ['#22d3ee', '#f59e0b', '#a78bfa', '#34d399', '#f472b6', '#facc15'];

export function rangeWindow(range: TrendRange, now: number): { from: string; to: string } {
  const ms = TREND_RANGES.find((r) => r.key === range)?.ms ?? 3_600_000;
  return { from: new Date(now - ms).toISOString(), to: new Date(now).toISOString() };
}

/** The value a bucket is drawn at: avg for numbers, last state for booleans. */
export function bucketValue(b: TrendBucket, dataType: TrendSeries['dataType']): number | null {
  if (dataType === 'bool') return typeof b.last === 'boolean' ? (b.last ? 1 : 0) : b.avg === null ? null : b.avg >= 0.5 ? 1 : 0;
  return b.avg;
}

export function bucketQuality(b: TrendBucket): 'GOOD' | 'UNCERTAIN' | 'BAD' {
  return b.badCount > 0 ? 'BAD' : b.uncertainCount > 0 ? 'UNCERTAIN' : 'GOOD';
}

export interface Scale {
  /** shared: every series in its own unit on one axis; normalized: each series 0..100 % of its own range */
  mode: 'shared' | 'normalized';
  unit: string | null;
  min: number;
  max: number;
  /** series value -> axis value */
  toAxis: (s: TrendSeries, v: number) => number;
}

function seriesRange(s: TrendSeries): [number, number] {
  if (s.dataType === 'bool') return [0, 1];
  const lo = s.euMin ?? s.summary.min ?? 0;
  const hi = s.euMax ?? s.summary.max ?? lo + 1;
  return hi > lo ? [lo, hi] : [lo - 1, hi + 1];
}

/** One axis when every series has the same unit (and no boolean is mixed in), else % of each range. */
export function chooseScale(series: TrendSeries[]): Scale {
  const units = new Set(series.map((s) => (s.dataType === 'bool' ? '__bool__' : s.unit ?? '')));
  if (series.length > 0 && units.size === 1) {
    const only = series[0];
    if (only.dataType === 'bool') return { mode: 'shared', unit: null, min: -0.1, max: 1.1, toAxis: (_s, v) => v };
    let lo = Infinity;
    let hi = -Infinity;
    for (const s of series) for (const b of s.buckets) {
      if (b.min !== null) lo = Math.min(lo, b.min);
      if (b.max !== null) hi = Math.max(hi, b.max);
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) [lo, hi] = seriesRange(only);
    if (lo === hi) { lo -= 1; hi += 1; }
    const pad = (hi - lo) * 0.08;
    return { mode: 'shared', unit: only.unit, min: lo - pad, max: hi + pad, toAxis: (_s, v) => v };
  }
  return {
    mode: 'normalized', unit: '%', min: -5, max: 105,
    toAxis: (s, v) => {
      const [lo, hi] = seriesRange(s);
      return ((v - lo) / (hi - lo)) * 100;
    },
  };
}

/** The bucket of a series nearest to time t (within one bucket), for the hover tooltip. */
export function nearestBucket(s: TrendSeries, t: number, bucketMs: number): TrendBucket | null {
  let best: TrendBucket | null = null;
  let bestD = Infinity;
  for (const b of s.buckets) {
    const d = Math.abs(Date.parse(b.ts) + bucketMs / 2 - t);
    if (d < bestD) { bestD = d; best = b; }
  }
  return best && bestD <= bucketMs ? best : null;
}

export function formatBucketSize(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} h`;
  return `${Math.round(seconds / 86400)} d`;
}
