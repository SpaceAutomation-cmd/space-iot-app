'use client';

/**
 * One platform module on the Command Center: state, assets reporting / registered, a status bar
 * (live · alarm · delayed · offline · no data) and the module's key facts. Built from a
 * ModuleSummary (lib/commandCenter.ts); unknown values render as "—", never as 0.
 */
import { memo, type ElementType } from 'react';
import Link from 'next/link';
import { AlertOctagon, AlertTriangle, ArrowUpRight, CheckCircle2, CircleDashed, Loader2, XCircle } from 'lucide-react';
import type { ModuleState, ModuleSummary, Tone } from '@/lib/commandCenter';
import { relativeTime } from '@/lib/dashboard';

const STATE: Record<ModuleState, { label: string; pill: string; accent: string; icon: ElementType }> = {
  ok: { label: 'Normal', pill: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 ring-emerald-500/30', accent: 'from-emerald-500 to-emerald-400', icon: CheckCircle2 },
  attention: { label: 'Attention', pill: 'bg-amber-500/10 text-amber-800 dark:text-amber-300 ring-amber-500/30', accent: 'from-amber-500 to-amber-400', icon: AlertTriangle },
  critical: { label: 'Critical', pill: 'bg-red-500/10 text-red-700 dark:text-red-300 ring-red-500/30', accent: 'from-red-600 to-red-500', icon: AlertOctagon },
  empty: { label: 'Nothing registered', pill: 'bg-muted text-muted-foreground ring-border', accent: 'from-slate-400/60 to-slate-300/60', icon: CircleDashed },
  loading: { label: 'Loading', pill: 'bg-muted text-muted-foreground ring-border', accent: 'from-slate-400/40 to-slate-300/40', icon: Loader2 },
  error: { label: 'Unavailable', pill: 'bg-red-500/10 text-red-700 dark:text-red-300 ring-red-500/25', accent: 'from-red-400/70 to-red-300/70', icon: XCircle },
};

export const SEGMENT_CLASS: Record<string, string> = {
  online: 'bg-emerald-500', alarm: 'bg-red-500', stale: 'bg-amber-500', offline: 'bg-slate-500', nodata: 'bg-slate-300 dark:bg-slate-600',
};

const TONE: Record<Tone, string> = {
  ok: 'text-emerald-700 dark:text-emerald-400', warning: 'text-amber-700 dark:text-amber-400', danger: 'text-red-700 dark:text-red-400',
  neutral: 'text-foreground', info: 'text-sky-700 dark:text-sky-400',
};

function StatusBar({ m }: { m: ModuleSummary }) {
  const total = m.segments.reduce((n, s) => n + s.count, 0);
  if (!total) return <div className="h-2 rounded-full bg-muted/70" aria-hidden="true" />;
  const label = m.segments.filter((s) => s.count).map((s) => `${s.count} ${s.label.toLowerCase()}`).join(', ');
  return (
    <div>
      <div className="flex h-2 rounded-full overflow-hidden bg-muted/70 gap-px" role="img" aria-label={`${m.title}: ${label}`}>
        {m.segments.filter((s) => s.count).map((s) => (
          <span key={s.key} className={SEGMENT_CLASS[s.key]} style={{ width: `${(s.count / total) * 100}%` }} />
        ))}
      </div>
      <ul className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground" aria-hidden="true">
        {m.segments.filter((s) => s.count).map((s) => (
          <li key={s.key} className="inline-flex items-center gap-1.5">
            <span className={`w-2 h-2 rounded-sm ${SEGMENT_CLASS[s.key]}`} />{s.label} <b className="font-semibold text-foreground tabular-nums">{s.count}</b>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ModuleCardImpl({ m, icon: Icon, now }: { m: ModuleSummary; icon: ElementType; now: number }) {
  const st = STATE[m.state];
  const StateIcon = st.icon;
  const busy = m.state === 'loading';
  const headingId = `module-${m.key}`;
  return (
    <section aria-labelledby={headingId} aria-busy={busy || undefined}
      className="relative flex flex-col rounded-2xl border border-border/60 bg-card shadow-sm overflow-hidden min-w-0">
      <span className={`absolute inset-x-0 top-0 h-1 bg-gradient-to-r ${st.accent}`} aria-hidden="true" />
      <div className="p-4 sm:p-5 flex flex-col gap-4 flex-1">
        <header className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <span className="grid place-items-center w-10 h-10 rounded-xl bg-brand-500/10 text-brand-700 dark:text-brand-300 shrink-0" aria-hidden="true">
              <Icon className="w-5 h-5" />
            </span>
            <div className="min-w-0">
              <h3 id={headingId} className="text-sm font-semibold text-foreground truncate">{m.title}</h3>
              <span className={`mt-1 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ring-1 ring-inset ${st.pill}`}>
                <StateIcon className={`w-3 h-3 ${busy ? 'animate-spin' : ''}`} aria-hidden="true" />{st.label}
              </span>
            </div>
          </div>
          <Link href={m.href} className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-brand-700 dark:text-brand-300 hover:bg-brand-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring shrink-0"
            aria-label={`Open ${m.title}`}>
            Open <ArrowUpRight className="w-3.5 h-3.5" aria-hidden="true" />
          </Link>
        </header>

        {busy ? (
          <div className="space-y-3" aria-hidden="true">
            <div className="h-8 w-28 rounded-md bg-muted/60 animate-pulse" />
            <div className="h-2 rounded-full bg-muted/60 animate-pulse" />
            <div className="h-10 rounded-md bg-muted/40 animate-pulse" />
          </div>
        ) : (
          <>
            <p className="flex items-baseline gap-2">
              <span className={`text-3xl font-bold tabular-nums leading-none ${m.total === null ? 'text-muted-foreground' : 'text-foreground'}`}>
                {m.online === null ? '—' : m.online}
              </span>
              <span className="text-sm text-muted-foreground">
                {m.total === null ? 'unavailable' : <>/ <span className="tabular-nums">{m.total}</span> {m.unit} reporting</>}
              </span>
            </p>
            <StatusBar m={m} />
            {m.facts.length > 0 && (
              <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
                {m.facts.map((f) => (
                  <div key={f.label} className="min-w-0">
                    <dt className="text-muted-foreground truncate">{f.label}</dt>
                    <dd className={`font-semibold tabular-nums truncate ${TONE[f.tone ?? 'neutral']}`}>
                      {f.time ? <time dateTime={f.time} title={new Date(f.time).toLocaleString()}>{relativeTime(f.time, now)}</time> : f.value}
                    </dd>
                  </div>
                ))}
              </dl>
            )}
          </>
        )}
        {m.note && (
          <p className={`mt-auto text-xs ${m.state === 'error' ? 'text-red-700 dark:text-red-400' : 'text-muted-foreground'}`} role={m.state === 'error' ? 'alert' : undefined}>
            {m.note}
          </p>
        )}
      </div>
    </section>
  );
}

export const ModuleCard = memo(ModuleCardImpl);
