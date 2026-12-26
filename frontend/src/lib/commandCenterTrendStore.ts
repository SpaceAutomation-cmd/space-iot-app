/**
 * Session memory for the Command Center's Device Activity trend: the fleet counts the page sampled
 * (online / not reporting / alarms per minute), so a reload continues the series instead of
 * starting empty. sessionStorage only (gone when the tab closes), keyed per user, and tagged with
 * what the series measures (scope + modules): a different scope or module set starts a new series.
 * Holds counts only (no names, ids or readings). Malformed or foreign data is ignored.
 */
import { parseTrend, type TrendSample } from './commandCenter';

const PREFIX = 'spaceiot.cc.trend.';
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface TrendStore {
  load(series: string, now: number): TrendSample[];
  save(series: string, samples: TrendSample[]): void;
}

interface Storage { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void }

export function trendStore(storage: Storage | null, userId: () => string | null | undefined): TrendStore {
  const key = () => { const id = userId(); return id && SAFE_ID.test(id) ? PREFIX + id : null; };
  return {
    load(series, now) {
      const k = key();
      if (!storage || !k) return [];
      try {
        const raw: unknown = JSON.parse(storage.getItem(k) ?? 'null');
        if (!raw || typeof raw !== 'object' || (raw as { series?: unknown }).series !== series) return [];
        return parseTrend((raw as { samples?: unknown }).samples, now);
      } catch {
        return [];
      }
    },
    save(series, samples) {
      const k = key();
      if (!storage || !k) return;
      try { storage.setItem(k, JSON.stringify({ series, samples })); } catch { /* quota / private mode: memory only */ }
    },
  };
}

/** The browser's sessionStorage, or null (SSR, blocked storage). */
export function browserSessionStorage(): Storage | null {
  try { return typeof window !== 'undefined' ? window.sessionStorage : null; } catch { return null; }
}
