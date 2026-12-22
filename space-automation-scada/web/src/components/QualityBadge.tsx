import type { Quality } from '../lib/types';

const REASON_TEXT: Record<string, string> = {
  wire_break: 'WIRE BREAK',
  out_of_range: 'OUT OF RANGE',
  comm_error: 'COMM ERROR',
  invalid_raw: 'INVALID RAW',
  read_error: 'READ ERROR',
  timeout: 'TIMEOUT',
  illegal_address: 'ILLEGAL ADDR',
  device_busy: 'DEVICE BUSY',
  stale: 'NO UPDATE',
  no_data: 'NO DATA',
  stream_lost: 'NO LINK',
  session_expired: 'SESSION EXPIRED',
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

/** Badge colour for a quality: UNCERTAIN is amber like STALE but its own class, never green. */
export function qualityTone(q: Quality | 'NO_DATA'): 'good' | 'uncertain' | 'bad' | 'stale' {
  return q === 'GOOD' ? 'good' : q === 'UNCERTAIN' ? 'uncertain' : q === 'BAD' ? 'bad' : 'stale';
}

/** GOOD (green) / UNCERTAIN (amber, the raw reason: under_range / over_range) / BAD (red, with reason such
 * as WIRE BREAK) / STALE (amber). */
export function QualityBadge({ quality, reason, compact }: Props) {
  const q = quality ?? 'NO_DATA';
  const tone = qualityTone(q);
  const label = q === 'NO_DATA' ? 'STALE' : q;
  // UNCERTAIN shows the engine's reason code as is ("UNCERTAIN · under_range"), so it reads as a range note.
  const why = q === 'GOOD' ? null : q === 'UNCERTAIN' ? (reason ?? null) : reasonText(reason ?? (q === 'NO_DATA' ? 'no_data' : null));
  return (
    <span className={`badge badge-${tone}`} data-testid="quality-badge" data-quality={label} title={reason ?? undefined}>
      {label}
      {!compact && why ? <span className="badge-reason"> · {why}</span> : null}
    </span>
  );
}
