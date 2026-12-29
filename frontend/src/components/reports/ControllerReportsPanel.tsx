'use client';

/**
 * Reports › 4G Controllers (Phase 2C). Real data only: every preview and file comes from
 * GET /api/reports/controllers/:type, which is owner-scoped, filtered by the shared
 * Project → Plant → Site selection, rate limited and audited by the backend.
 */
import { useEffect, useId, useMemo, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { Download, Eye, FileSpreadsheet, FileText, Loader2, Table2 } from 'lucide-react';
import type { AppDispatch, RootState } from '@/store/store';
import { fetchControllers } from '@/store/slices/controllerSlice';
import { HierarchyScopeFilter } from '@/components/hierarchy/HierarchyScopeFilter';
import { matchesScope, scopeLabel } from '@/lib/hierarchy';
import {
  FORMAT_LABELS, PRESETS, PresetKey, REPORT_FORMATS, REPORT_INFO, REPORT_TYPES, ReportType,
  fromLocalInput, localUtcOffset, presetRange, toLocalInput, validateReportRange,
} from '@/lib/reportExport';
import { ReportPreview, downloadReport, previewReport } from '@/lib/reportDownload';

const selectCls = 'h-9 px-2.5 text-sm rounded-lg border border-border/60 bg-background text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:[color-scheme:dark]';
const FORMAT_ICON = { csv: Table2, xlsx: FileSpreadsheet, pdf: FileText } as const;

export function ControllerReportsPanel() {
  const dispatch = useDispatch<AppDispatch>();
  const id = useId();
  const { entries, loaded } = useSelector((s: RootState) => s.controllers);
  const { scope, tree } = useSelector((s: RootState) => s.hierarchy);
  useEffect(() => { if (!loaded) dispatch(fetchControllers()); }, [loaded, dispatch]);

  const [type, setType] = useState<ReportType>('telemetry');
  const [preset, setPreset] = useState<PresetKey>(REPORT_INFO.telemetry.defaultPreset);
  const [customFrom, setCustomFrom] = useState(() => toLocalInput(new Date(Date.now() - 86_400_000)));
  const [customTo, setCustomTo] = useState(() => toLocalInput(new Date()));
  const [controllerId, setControllerId] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [preview, setPreview] = useState<ReportPreview | null>(null);

  const inScope = useMemo(() => entries.filter((e) => matchesScope(e.device.controller?.registration, scope)), [entries, scope]);
  useEffect(() => { if (controllerId && !inScope.some((e) => e.device._id === controllerId)) setControllerId(''); }, [inScope, controllerId]);
  useEffect(() => { setPreview(null); }, [type, scope, controllerId, preset, customFrom, customTo]);

  const range = () => (preset === 'custom'
    ? { from: fromLocalInput(customFrom), to: fromLocalInput(customTo) }
    : presetRange(preset));
  const request = () => {
    const { from, to } = range();
    const err = validateReportRange(type, from, to);
    if (err || !from || !to) { setMessage({ tone: 'error', text: err ?? 'Choose a period.' }); return null; }
    return { type, scope, controllerId: controllerId || undefined, from, to, utcOffset: localUtcOffset() };
  };

  const runPreview = async () => {
    const r = request();
    if (!r) return;
    setBusy('preview'); setMessage(null);
    const res = await previewReport(r);
    setBusy(null);
    if (!res.ok) { setMessage({ tone: 'error', text: res.message }); return; }
    setPreview(res.data);
  };
  const runDownload = async (format: (typeof REPORT_FORMATS)[number]) => {
    const r = request();
    if (!r) return;
    setBusy(format); setMessage(null);
    const res = await downloadReport({ ...r, format });
    setBusy(null);
    setMessage(res.ok
      ? { tone: 'ok', text: `Downloaded ${res.data.filename}${res.data.rows !== null ? ` (${res.data.rows.toLocaleString()} rows)` : ''}.` }
      : { tone: 'error', text: res.message });
  };

  const scopeText = scopeLabel(scope, tree);
  return (
    <div className="space-y-5">
      <section className="surface-card rounded-xl border border-border/50 bg-card/60 p-4 space-y-4" aria-label="Report options">
        <div role="radiogroup" aria-label="Report type" className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          {REPORT_TYPES.map((t) => (
            <button
              key={t} type="button" role="radio" aria-checked={type === t}
              onClick={() => { setType(t); setPreset(REPORT_INFO[t].defaultPreset); }}
              className={`text-left rounded-xl border px-3 py-2.5 transition-colors ${type === t ? 'border-brand-500/50 bg-brand-500/10' : 'border-border/50 hover:bg-muted/30'}`}
            >
              <span className="block text-sm font-semibold">{REPORT_INFO[t].label}</span>
              <span className="block text-xs text-muted-foreground mt-0.5">{REPORT_INFO[t].description}</span>
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-end gap-3">
          <HierarchyScopeFilter />
          <label className="flex flex-col gap-1 min-w-0">
            <span className="text-xs text-muted-foreground">Controller</span>
            <select value={controllerId} onChange={(e) => setControllerId(e.target.value)} className={`${selectCls} max-w-[16rem]`}>
              <option value="">All controllers{scopeText ? ' in this scope' : ''} ({inScope.length})</option>
              {inScope.map((e) => (
                <option key={e.device._id} value={e.device._id}>{e.device.name}{e.device.controller.assetId ? ` (${e.device.controller.assetId})` : ''}</option>
              ))}
            </select>
          </label>
        </div>

        <div className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">Period</span>
            <select value={preset} onChange={(e) => setPreset(e.target.value as PresetKey)} className={selectCls}>
              {PRESETS.filter((p) => p.ms <= REPORT_INFO[type].maxDays * 86_400_000).map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
              <option value="custom">Custom…</option>
            </select>
          </label>
          {preset === 'custom' && (
            <>
              <label className="flex flex-col gap-1">
                <span className="text-xs text-muted-foreground">From</span>
                <input id={`${id}-from`} type="datetime-local" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} className={selectCls} />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-xs text-muted-foreground">To</span>
                <input id={`${id}-to`} type="datetime-local" value={customTo} onChange={(e) => setCustomTo(e.target.value)} className={selectCls} />
              </label>
            </>
          )}
          <p className="text-[11px] text-muted-foreground pb-2">Up to {REPORT_INFO[type].maxDays} days. Times in your local time zone.</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={runPreview} disabled={!!busy} className="inline-flex items-center gap-1.5 px-3 py-2 text-sm rounded-xl border border-border/60 hover:bg-muted/40 disabled:opacity-50">
            {busy === 'preview' ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <Eye className="w-4 h-4" aria-hidden="true" />} Preview
          </button>
          {REPORT_FORMATS.map((f) => {
            const Icon = FORMAT_ICON[f];
            return (
              <button key={f} type="button" onClick={() => runDownload(f)} disabled={!!busy}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium rounded-xl bg-brand-500/10 text-brand-700 dark:text-brand-300 border border-brand-500/30 hover:bg-brand-500/20 disabled:opacity-50">
                {busy === f ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <Icon className="w-4 h-4" aria-hidden="true" />}
                <Download className="w-3.5 h-3.5" aria-hidden="true" /> {FORMAT_LABELS[f]}
              </button>
            );
          })}
        </div>
        {message && (
          <p role={message.tone === 'error' ? 'alert' : 'status'} className={`text-sm ${message.tone === 'error' ? 'text-red-700 dark:text-red-400' : 'text-emerald-700 dark:text-emerald-400'}`}>{message.text}</p>
        )}
      </section>

      {preview && (
        <section className="surface-card rounded-xl border border-border/50 bg-card/60 p-4 space-y-3" aria-label="Report preview">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-sm font-semibold">{preview.title}</h3>
            <p className="text-xs text-muted-foreground">
              {preview.rows.length === 0 ? 'No rows' : `Showing ${preview.rows.length} row${preview.rows.length === 1 ? '' : 's'}${preview.rows.length >= preview.previewLimit ? ` (preview limit; the download contains all rows)` : ''}`}
            </p>
          </div>
          <dl className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
            {preview.meta.map(([k, v]) => <div key={k}><dt className="inline text-muted-foreground">{k}: </dt><dd className="inline">{v}</dd></div>)}
          </dl>
          {preview.rows.length > 0 && (
            <div className="overflow-x-auto max-h-[420px] rounded-lg border border-border/40">
              <table className="min-w-full text-xs">
                <thead className="sticky top-0 bg-muted/80 backdrop-blur">
                  <tr>{preview.columns.map((c) => <th key={c.label} scope="col" className="px-2 py-1.5 text-left font-semibold whitespace-nowrap">{c.label}</th>)}</tr>
                </thead>
                <tbody>
                  {preview.rows.map((r, i) => (
                    <tr key={i} className="odd:bg-muted/20">
                      {r.map((v, j) => <td key={j} className={`px-2 py-1 whitespace-nowrap ${preview.columns[j]?.kind === 'number' ? 'text-right tabular-nums' : ''}`}>{v === null ? '' : String(v)}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {preview.notes.length > 0 && (
            <ul className="text-[11px] text-muted-foreground list-disc pl-4 space-y-0.5">{preview.notes.map((n, i) => <li key={i} className="break-words">{n}</li>)}</ul>
          )}
        </section>
      )}
    </div>
  );
}
