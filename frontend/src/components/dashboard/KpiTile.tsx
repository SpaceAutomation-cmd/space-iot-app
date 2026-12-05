'use client';

import type { ElementType, ReactNode } from 'react';
import Link from 'next/link';

export type KpiTone = 'neutral' | 'success' | 'warning' | 'danger' | 'info';

const TONE: Record<KpiTone, { value: string; icon: string; bar: string }> = {
  neutral: { value: 'text-foreground', icon: 'text-muted-foreground bg-muted/50', bar: 'bg-slate-400/60' },
  success: { value: 'text-emerald-700 dark:text-emerald-400', icon: 'text-emerald-600 dark:text-emerald-400 bg-emerald-500/10', bar: 'bg-emerald-500/70' },
  warning: { value: 'text-amber-700 dark:text-amber-400', icon: 'text-amber-600 dark:text-amber-400 bg-amber-500/10', bar: 'bg-amber-500/70' },
  danger: { value: 'text-red-700 dark:text-red-400', icon: 'text-red-600 dark:text-red-400 bg-red-500/10', bar: 'bg-red-500/70' },
  info: { value: 'text-sky-700 dark:text-sky-400', icon: 'text-sky-600 dark:text-sky-400 bg-sky-500/10', bar: 'bg-sky-500/70' },
};

interface KpiTileProps {
  label: string;
  /** null = data unavailable (rendered as "—", never as 0). */
  value: number | string | null;
  sub?: ReactNode;
  icon: ElementType;
  tone?: KpiTone;
  href?: string;
  loading?: boolean;
}

/** Compact KPI tile. Fixed height (no layout shift between loading / loaded). */
export function KpiTile({ label, value, sub, icon: Icon, tone = 'neutral', href, loading }: KpiTileProps) {
  const t = TONE[tone];
  const unavailable = value === null;
  const body = (
    <div className={`relative h-full min-h-[112px] rounded-xl border border-border/50 bg-card p-3 sm:p-4 ${href ? 'hover:border-border transition-colors' : ''}`}>
      <span className={`absolute left-0 top-3 bottom-3 w-[3px] rounded-full ${t.bar}`} aria-hidden="true" />
      <div className="flex items-start justify-between gap-2 pl-2">
        <div className="min-w-0">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{label}</p>
          {loading ? (
            <div className="mt-2 h-7 w-16 rounded-md bg-muted/60 animate-pulse" aria-hidden="true" />
          ) : (
            <p className={`mt-1.5 text-2xl font-bold tabular-nums leading-none ${unavailable ? 'text-muted-foreground' : t.value}`}>
              {unavailable ? '—' : value}
            </p>
          )}
          <p className="mt-1.5 text-xs text-muted-foreground line-clamp-2 sm:line-clamp-1">
            {loading ? <span className="sr-only">Loading</span> : unavailable ? 'Unavailable' : sub}
          </p>
        </div>
        <span className={`p-2 rounded-lg shrink-0 ${t.icon}`} aria-hidden="true"><Icon className="w-4 h-4" /></span>
      </div>
    </div>
  );
  if (!href) return <div aria-busy={loading || undefined}>{body}</div>;
  return (
    <Link href={href} className="block h-full rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      aria-label={`${label}: ${loading ? 'loading' : unavailable ? 'unavailable' : value}. Open details`}>
      {body}
    </Link>
  );
}

/** Section card with a real heading (h2) for landmark navigation. */
export function Panel({ id, title, subtitle, action, children, className = '' }: {
  id: string; title: string; subtitle?: ReactNode; action?: ReactNode; children: ReactNode; className?: string;
}) {
  return (
    <section aria-labelledby={id} className={`rounded-xl border border-border/50 bg-card p-4 sm:p-5 min-w-0 ${className}`}>
      <header className="flex flex-wrap items-start justify-between gap-2 mb-4">
        <div className="min-w-0">
          <h2 id={id} className="text-sm font-semibold text-foreground">{title}</h2>
          {subtitle && <p className="text-xs text-muted-foreground mt-0.5">{subtitle}</p>}
        </div>
        {action}
      </header>
      {children}
    </section>
  );
}
