'use client';

import type { ReactNode } from 'react';

/** Shared section card for the read-only controller detail page. */
export function DetailCard({
  title, subtitle, icon: Icon, right, children, className = '',
}: {
  title: string;
  subtitle?: ReactNode;
  icon?: React.ElementType;
  right?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`rounded-xl border border-border/50 bg-card/60 backdrop-blur-sm p-4 sm:p-5 min-w-0 ${className}`} aria-label={title}>
      <header className="flex flex-wrap items-start justify-between gap-2 mb-4">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
            {Icon && <Icon className="w-4 h-4 text-brand-600 dark:text-brand-400 shrink-0" aria-hidden="true" />}
            {title}
          </h2>
          {subtitle && <p className="text-xs text-muted-foreground mt-0.5">{subtitle}</p>}
        </div>
        {right}
      </header>
      {children}
    </section>
  );
}

/** Label/value row (non-interactive). */
export function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 py-1.5 text-sm border-b border-slate-500/15 last:border-0">
      <dt className="text-muted-foreground shrink-0">{label}</dt>
      <dd className="text-right min-w-0 break-words">{children}</dd>
    </div>
  );
}

/** Small "last known value" marker used when data is stale/offline. */
export function LastKnownTag() {
  return (
    <span className="inline-flex items-center rounded-md border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber-700 dark:text-amber-400">
      Last known
    </span>
  );
}
