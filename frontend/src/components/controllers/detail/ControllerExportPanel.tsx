'use client';

/**
 * Controller detail › Export (Phase 2C): this controller's telemetry (the history range shown in
 * the chart) and alarm history (last 30 days) as CSV, Excel or PDF. Same backend endpoint as the
 * Reports page — owner-scoped, rate limited and audited.
 */
import { useState } from 'react';
import { Download, FileDown, Loader2 } from 'lucide-react';
import { DetailCard } from './DetailCard';
import { EMPTY_SCOPE } from '@/lib/hierarchy';
import { FORMAT_LABELS, REPORT_FORMATS, ReportType, localUtcOffset } from '@/lib/reportExport';
import { downloadReport } from '@/lib/reportDownload';

interface Props {
  deviceId: string;
  /** Telemetry export window in ms (the chart's history range). */
  historyMs: number;
  historyLabel: string;
}

const ALARM_WINDOW_MS = 30 * 86_400_000;

export function ControllerExportPanel({ deviceId, historyMs, historyLabel }: Props) {
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  const run = async (type: ReportType, format: (typeof REPORT_FORMATS)[number]) => {
    const to = new Date();
    const from = new Date(to.getTime() - (type === 'telemetry' ? historyMs : ALARM_WINDOW_MS));
    setBusy(`${type}-${format}`);
    setMessage(null);
    const r = await downloadReport({ type, format, scope: EMPTY_SCOPE, controllerId: deviceId, from, to, utcOffset: localUtcOffset() });
    setBusy(null);
    setMessage(r.ok ? { tone: 'ok', text: `Downloaded ${r.data.filename}.` } : { tone: 'error', text: r.message });
  };

  const row = (type: ReportType, label: string) => (
    <div className="flex flex-wrap items-center justify-between gap-2 py-1.5">
      <span className="text-sm">{label}</span>
      <div className="flex gap-1.5">
        {REPORT_FORMATS.map((f) => (
          <button key={f} type="button" onClick={() => run(type, f)} disabled={!!busy}
            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-lg border border-border/60 hover:bg-muted/40 disabled:opacity-50">
            {busy === `${type}-${f}` ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <Download className="w-3.5 h-3.5" aria-hidden="true" />}
            {FORMAT_LABELS[f]}
          </button>
        ))}
      </div>
    </div>
  );

  return (
    <DetailCard title="Export" icon={FileDown} subtitle="Engineering units and tag names; more options under Reports › 4G Controllers.">
      <div className="divide-y divide-border/30">
        {row('telemetry', `Telemetry — ${historyLabel}`)}
        {row('alarms', 'Alarm history — last 30 days')}
      </div>
      {message && <p role={message.tone === 'error' ? 'alert' : 'status'} className={`mt-2 text-xs ${message.tone === 'error' ? 'text-red-700 dark:text-red-400' : 'text-emerald-700 dark:text-emerald-400'}`}>{message.text}</p>}
    </DetailCard>
  );
}
