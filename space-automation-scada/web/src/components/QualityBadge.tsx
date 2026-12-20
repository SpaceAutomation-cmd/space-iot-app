import type { Quality } from '../lib/types';

const REASON_TEXT: Record<string, string> = {
  wire_break: 'WIRE BREAK',
  out_of_range: 'OVER RANGE',
  comm_error: 'COMM ERROR',
  invalid_raw: 'INVALID RAW',
  read_error: 'READ ERROR',
  timeout: 'TIMEOUT',
  illegal_address: 'ILLEGAL ADDR',
  device_busy: 'DEVICE BUSY',
  stale: 'NO UPDATE',
  no_data: 'NO DATA',
};

export function reasonText(reason: string | null | undefined): string | null {
  if (!reason) return null;
  return REASON_TEXT[reason] ?? reason.toUpperCase();
}

interface Props {
  quality: Quality | 'NO_DATA' | null | undefined;
  reason?: string | null;
  compact?: boolean;
}

/** GOOD (green) / BAD (red, with reason such as WIRE BREAK) / STALE (amber). */
export function QualityBadge({ quality, reason, compact }: Props) {
  const q = quality ?? 'NO_DATA';
  const tone = q === 'GOOD' ? 'good' : q === 'BAD' ? 'bad' : 'stale';
  const label = q === 'NO_DATA' ? 'STALE' : q;
  const why = q === 'GOOD' ? null : reasonText(reason ?? (q === 'NO_DATA' ? 'no_data' : null));
  return (
    <span className={`badge badge-${tone}`} data-testid="quality-badge" data-quality={label} title={reason ?? undefined}>
      {label}
      {!compact && why ? <span className="badge-reason"> · {why}</span> : null}
    </span>
  );
}
