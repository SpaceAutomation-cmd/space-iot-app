'use client';

/**
 * Bulk CSV import of 4G controllers (engineer / admin / super_admin). The file is parsed in the
 * browser and sent in batches of ≤ 1000 rows: first a dry run (every row validated by the server:
 * identity formats, duplicates in the file and in the fleet, hierarchy codes in your scope, board
 * revision), then the import of the valid rows. Progress is shown per batch.
 * armMinutes: blank = auto-armed for 24 h (backend default), 0 = not armed.
 */
import { useId, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Download, FileUp, Loader2, Upload, X } from 'lucide-react';
import {
  BATCH_SIZE, BULK_ARM_HELP, ImportSummary, MappedCsv, chunk, errorsCsv, mapCsv, mergeResults, parseCsv, templateCsv,
} from '@/lib/csvImport';
import { bulkImportApi } from '@/lib/provisioningApi';

function save(text: string, name: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export function BulkImportModal({ onClose, onImported }: { onClose: () => void; onImported: (created: number) => void }) {
  const titleId = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [mapped, setMapped] = useState<MappedCsv | null>(null);
  const [phase, setPhase] = useState<'idle' | 'validating' | 'validated' | 'importing' | 'done'>('idle');
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [summary, setSummary] = useState<ImportSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [onlyErrors, setOnlyErrors] = useState(true);
  const busy = phase === 'validating' || phase === 'importing';

  const onFile = async (f: File | undefined) => {
    setError(null); setSummary(null); setPhase('idle');
    if (!f) return;
    if (f.size > 5 * 1024 * 1024) { setError('File too large (max 5 MB).'); return; }
    setFileName(f.name);
    const m = mapCsv(parseCsv(await f.text()));
    setMapped(m);
    if (m.missingColumns.length) setError(`Missing column(s): ${m.missingColumns.join(', ')}. Download the template for the exact headers.`);
    else if (m.duplicateColumns.length) setError(`Duplicate column(s): ${m.duplicateColumns.join(', ')}.`);
    else if (!m.rows.length) setError('No data rows found.');
  };

  const run = async (dryRun: boolean) => {
    if (!mapped) return;
    setError(null);
    const batches = chunk(mapped.rows, BATCH_SIZE);
    setProgress({ done: 0, total: batches.length });
    setPhase(dryRun ? 'validating' : 'importing');
    const results: Array<{ offset: number; rows: ImportSummary['rows'] }> = [];
    for (let i = 0; i < batches.length; i++) {
      const r = await bulkImportApi(batches[i], dryRun);
      if (!r.ok) {
        setError(`Batch ${i + 1} of ${batches.length}: ${r.message}`);
        setPhase(dryRun ? 'idle' : 'validated');
        if (results.length) setSummary(mergeResults(results, mapped.lines));
        return;
      }
      results.push({ offset: i * BATCH_SIZE, rows: r.data.rows as ImportSummary['rows'] });
      setProgress({ done: i + 1, total: batches.length });
    }
    const s = mergeResults(results, mapped.lines);
    setSummary(s);
    setPhase(dryRun ? 'validated' : 'done');
    if (!dryRun) onImported(s.created);
  };

  const shown = useMemo(() => (summary ? summary.rows.filter((r) => !onlyErrors || r.status === 'error').slice(0, 500) : []), [summary, onlyErrors]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-labelledby={titleId} className="w-full max-w-4xl max-h-[92vh] overflow-y-auto rounded-2xl border border-border/50 bg-card/95 shadow-xl p-5 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 id={titleId} className="flex items-center gap-2 text-base font-semibold"><FileUp className="w-4 h-4 text-brand-600 dark:text-brand-400" aria-hidden="true" /> Bulk import controllers (CSV)</h2>
            <p className="text-xs text-muted-foreground mt-0.5">Up to 20,000 rows per file, sent in batches of {BATCH_SIZE}. {BULK_ARM_HELP}</p>
          </div>
          <button type="button" onClick={onClose} disabled={busy} aria-label="Close" className="p-1 rounded-lg hover:bg-muted/50"><X className="w-4 h-4" /></button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => save(templateCsv(), 'controllers-import-template.csv')} className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-xl border border-border/50 hover:bg-muted/40">
            <Download className="w-4 h-4" aria-hidden="true" /> Template
          </button>
          <input ref={fileRef} type="file" accept=".csv,text/csv" className="hidden" onChange={(e) => onFile(e.target.files?.[0])} />
          <button type="button" onClick={() => fileRef.current?.click()} disabled={busy} className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-xl border border-brand-500/40 disabled:opacity-50">
            <Upload className="w-4 h-4" aria-hidden="true" /> Choose CSV
          </button>
          {fileName && mapped && <span className="text-xs text-muted-foreground">{fileName}: {mapped.rows.length.toLocaleString()} rows{mapped.unknownColumns.length ? ` · ignored columns: ${mapped.unknownColumns.join(', ')}` : ''}{mapped.tooManyRows ? ' · only the first 20,000 rows are used' : ''}</span>}
        </div>

        {busy && (
          <div aria-live="polite" className="space-y-1">
            <p className="text-xs text-muted-foreground">{phase === 'validating' ? 'Validating' : 'Importing'} batch {Math.min(progress.done + 1, progress.total)} of {progress.total}…</p>
            <div className="h-2 rounded-full bg-muted/40 overflow-hidden" role="progressbar" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.done}>
              <div className="h-full bg-gradient-to-r from-brand-500 to-cyan-500 transition-all" style={{ width: `${progress.total ? (progress.done / progress.total) * 100 : 0}%` }} />
            </div>
          </div>
        )}

        {summary && (
          <div className="space-y-2">
            <p className="flex flex-wrap items-center gap-3 text-sm">
              <span>{summary.total.toLocaleString()} rows</span>
              <span className="text-emerald-700 dark:text-emerald-400">{(phase === 'done' ? summary.created : summary.valid).toLocaleString()} {phase === 'done' ? 'created' : 'valid'}</span>
              <span className={summary.invalid ? 'text-red-700 dark:text-red-400' : 'text-muted-foreground'}>{summary.invalid.toLocaleString()} with errors</span>
              {summary.invalid > 0 && <button type="button" onClick={() => save(errorsCsv(summary), 'controllers-import-errors.csv')} className="text-xs underline underline-offset-2">Download errors</button>}
              <label className="inline-flex items-center gap-1 text-xs"><input type="checkbox" checked={onlyErrors} onChange={(e) => setOnlyErrors(e.target.checked)} /> Errors only</label>
            </p>
            {shown.length > 0 && (
              <div className="overflow-auto max-h-72 rounded-lg border border-border/40">
                <table className="min-w-full text-xs">
                  <thead className="sticky top-0 bg-muted/80"><tr><th scope="col" className="px-2 py-1 text-left">Line</th><th scope="col" className="px-2 py-1 text-left">Controller ID</th><th scope="col" className="px-2 py-1 text-left">Result</th></tr></thead>
                  <tbody>
                    {shown.map((r) => (
                      <tr key={r.line} className="border-t border-border/30">
                        <td className="px-2 py-1 tabular-nums">{r.line}</td>
                        <td className="px-2 py-1 font-mono">{r.controllerId || '—'}</td>
                        <td className={`px-2 py-1 ${r.status === 'error' ? 'text-red-700 dark:text-red-400' : 'text-emerald-700 dark:text-emerald-400'}`}>{r.status === 'error' ? r.errors.join('; ') : r.status}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {error && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</p>}
        {phase === 'done' && summary && <p className="flex items-center gap-2 text-sm text-emerald-700 dark:text-emerald-400"><CheckCircle2 className="w-4 h-4" aria-hidden="true" /> Imported {summary.created.toLocaleString()} controller{summary.created === 1 ? '' : 's'}.</p>}

        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="px-4 py-2 text-sm rounded-xl border border-border/50">{phase === 'done' ? 'Close' : 'Cancel'}</button>
          {phase !== 'done' && (
            <>
              <button type="button" onClick={() => run(true)} disabled={busy || !mapped || !!mapped.missingColumns.length || !mapped.rows.length} className="inline-flex items-center gap-2 px-4 py-2 text-sm rounded-xl border border-brand-500/40 disabled:opacity-50">
                {phase === 'validating' && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />} Validate (dry run)
              </button>
              <button type="button" onClick={() => run(false)} disabled={busy || phase !== 'validated' || !summary || summary.valid === 0}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-xl bg-gradient-to-r from-brand-500 to-cyan-500 text-white disabled:opacity-50">
                {phase === 'importing' && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />} Import {summary ? summary.valid.toLocaleString() : ''} valid rows
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
