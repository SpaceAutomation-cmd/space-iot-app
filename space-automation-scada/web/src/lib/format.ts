import type { LiveTag } from './types';

export function formatNumber(v: number, unit?: string | null): string {
  const abs = Math.abs(v);
  const digits = abs >= 100 ? 1 : abs >= 10 ? 2 : 2;
  return v.toFixed(digits) + (unit ? ` ${unit}` : '');
}

export function formatValue(value: LiveTag['value'] | undefined, unit?: string | null): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return value ? 'ON' : 'OFF';
  return formatNumber(value, unit);
}

export function formatRaw(raw: LiveTag['raw'] | undefined): string {
  if (raw === null || raw === undefined) return '—';
  if (typeof raw === 'boolean') return raw ? 'true' : 'false';
  return String(raw);
}

export function formatTime(iso: string | null | undefined, mode: 'local' | 'utc' = 'local'): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return mode === 'utc' ? d.toISOString().replace('T', ' ').replace(/\.\d+Z$/, 'Z') : d.toLocaleString();
}
