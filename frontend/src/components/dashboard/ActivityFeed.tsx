'use client';

import { memo, useEffect, useState } from 'react';
import Link from 'next/link';
import { AlertOctagon, AlertTriangle, CheckCircle2, Info } from 'lucide-react';
import type { ActivityItem, Severity } from '@/lib/dashboard';
import { relativeTime } from '@/lib/dashboard';
import { Panel } from './KpiTile';

const SEVERITY: Record<Severity, { icon: typeof Info; cls: string; label: string }> = {
  info: { icon: Info, cls: 'text-sky-600 dark:text-sky-400', label: 'Info' },
  success: { icon: CheckCircle2, cls: 'text-emerald-600 dark:text-emerald-400', label: 'OK' },
  warning: { icon: AlertTriangle, cls: 'text-amber-600 dark:text-amber-400', label: 'Warning' },
  critical: { icon: AlertOctagon, cls: 'text-red-600 dark:text-red-400', label: 'Critical' },
};
const SHOWN = 12;

/**
 * Live activity: recent logged controller events, live room events (connects, command ACKs and
 * outcomes) and Groundwater site transitions (bounded, deduplicated upstream).
 */
function ActivityFeedImpl({ items, names, loading, error, subtitle = 'Controller events · live', empty = 'No controller activity yet.' }: {
  items: ActivityItem[];
  names: Map<string, string>;
  loading: boolean;
  error: string | null;
  subtitle?: string;
  empty?: string;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(id); }, []);
  const shown = items.slice(0, SHOWN);

  return (
    <Panel id="dash-activity" title="Recent activity" subtitle={subtitle}>
      {error && <p className="text-xs text-red-700 dark:text-red-400 mb-2" role="alert">{error}</p>}
      {shown.length === 0 ? (
        <p className="text-sm text-muted-foreground py-4 text-center">{loading ? 'Loading…' : empty}</p>
      ) : (
        <ol className="space-y-3" aria-live="polite" aria-relevant="additions">
          {shown.map((a) => {
            const s = SEVERITY[a.severity];
            const Icon = s.icon;
            const name = names.get(a.deviceId);
            return (
              <li key={a.key} className="flex gap-2.5 text-sm">
                <Icon className={`w-4 h-4 mt-0.5 shrink-0 ${s.cls}`} aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <p className="leading-snug"><span className="sr-only">{s.label}: </span>{a.title}</p>
                  <p className="text-xs text-muted-foreground break-words">
                    {a.subject && a.href ? <Link href={a.href} className="hover:underline">{a.subject}</Link>
                      : name ? <Link href={`/scada/controllers/${encodeURIComponent(a.deviceId)}`} className="hover:underline">{name}</Link> : 'Controller'}
                    {a.detail && <> · {a.detail}</>}
                  </p>
                </div>
                <time dateTime={a.at} title={new Date(a.at).toLocaleString()} className="text-[11px] text-muted-foreground whitespace-nowrap tabular-nums">
                  {relativeTime(a.at, now)}
                </time>
              </li>
            );
          })}
        </ol>
      )}
    </Panel>
  );
}

export const ActivityFeed = memo(ActivityFeedImpl);
