// Multi-tab equipment popup: Status · Trends · Diagnostics · Control (locked, read-only Phase 1B).
import { useEffect, useMemo, useState } from 'react';
import type { EngineApi } from '../lib/api';
import { formatRaw, formatTime, formatValue } from '../lib/format';
import { tagByAlias, type LiveState } from '../lib/liveStore';
import { loopCurrentMa, pumpState, valveState, wireBreakStatus, type Equipment } from '../lib/pumpHouse';
import { bucketQuality, bucketValue, formatBucketSize, rangeWindow, TREND_RANGES, type TrendRange } from '../lib/trends';
import type { LiveTag, PlcTag, TrendSeries } from '../lib/types';
import { QualityBadge } from './QualityBadge';
import { TrendChart, type TrendPoint } from './TrendChart';

export type PopupTab = 'status' | 'trends' | 'diagnostics' | 'control';
const TABS: { key: PopupTab; label: string }[] = [
  { key: 'status', label: 'Status' },
  { key: 'trends', label: 'Trends' },
  { key: 'diagnostics', label: 'Diagnostics' },
  { key: 'control', label: 'Control' },
];

export const READ_ONLY_NOTICE = 'Read-Only Mode (Phase 1B — Remote Control Disabled)';
const MAX_TREND_POINTS = 5000;

interface Props {
  equipment: Equipment;
  live: LiveState;
  registry: Record<string, PlcTag>; // by alias
  api: EngineApi;
  projectId: string;
  onClose: () => void;
  initialTab?: PopupTab;
}

function headline(eq: Equipment, live: LiveState): string | null {
  const t = (role: string) => {
    const ref = eq.tags.find((r) => r.role === role);
    return ref ? tagByAlias(live, ref.alias) : undefined;
  };
  if (eq.kind === 'pump') return pumpState(t('run'), t('fault'));
  if (eq.kind === 'valve') return valveState(t('open'), t('closed'));
  return null;
}

export function EquipmentPopup({ equipment, live, registry, api, projectId, onClose, initialTab = 'status' }: Props) {
  const [tab, setTab] = useState<PopupTab>(initialTab);
  const state = headline(equipment, live);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={`${equipment.title} details`} data-testid="equipment-popup"
           onClick={(e) => e.stopPropagation()}>
        <header className="modal-head">
          <div>
            <div className="modal-kicker">{equipment.kind.toUpperCase()} · {equipment.id}</div>
            <h2>{equipment.title}</h2>
          </div>
          {state && <span className={`state-chip state-${state.toLowerCase()}`} data-testid="popup-state">{state}</span>}
          <button className="btn btn-ghost" onClick={onClose} aria-label="Close">✕</button>
        </header>
        <nav className="tabs" role="tablist">
          {TABS.map((t) => (
            <button key={t.key} role="tab" aria-selected={tab === t.key} className={tab === t.key ? 'tab active' : 'tab'}
                    data-testid={`tab-${t.key}`} onClick={() => setTab(t.key)}>
              {t.key === 'control' ? '🔒 ' : ''}{t.label}
            </button>
          ))}
        </nav>
        <section className="modal-body" role="tabpanel" data-testid={`panel-${tab}`}>
          {tab === 'status' && <StatusTab equipment={equipment} live={live} />}
          {tab === 'trends' && <TrendsTab equipment={equipment} live={live} registry={registry} api={api} projectId={projectId} />}
          {tab === 'diagnostics' && <DiagnosticsTab equipment={equipment} live={live} registry={registry} />}
          {tab === 'control' && <ControlTab equipment={equipment} />}
        </section>
      </div>
    </div>
  );
}

function StatusTab({ equipment, live }: { equipment: Equipment; live: LiveState }) {
  return (
    <table className="kv-table">
      <thead>
        <tr><th>Signal</th><th>Value</th><th>Raw</th><th>Quality</th><th>Sim</th><th>Updated (local)</th><th>Updated (UTC)</th></tr>
      </thead>
      <tbody>
        {equipment.tags.map((ref) => {
          const tag = tagByAlias(live, ref.alias);
          const when = tag?.sourceTime ?? tag?.receivedAt ?? null;
          return (
            <tr key={ref.alias} data-testid={`status-row-${ref.role}`}>
              <td><div>{ref.label}</div><div className="muted mono small">{ref.alias}</div></td>
              <td className="mono strong">{formatValue(tag?.value, tag?.engineeringUnit)}</td>
              <td className="mono">{formatRaw(tag?.raw)}</td>
              <td><QualityBadge quality={tag ? tag.quality : 'NO_DATA'} reason={tag?.qualityReason} /></td>
              <td>{tag?.simulation ? <span className="sim-flag">SIM</span> : <span className="muted">—</span>}</td>
              <td className="mono small">{formatTime(when, 'local')}</td>
              <td className="mono small">{formatTime(when, 'utc')}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function toPoint(tag: LiveTag): TrendPoint | null {
  const when = tag.sourceTime ?? tag.receivedAt;
  if (!when) return null;
  return { t: new Date(when).getTime(), v: tag.value, quality: tag.quality };
}

const POPUP_RANGES: TrendRange[] = ['15m', '1h', '6h', '24h'];

/** /trends buckets as chart points: bucket centre, avg (numbers) or last state (booleans), worst quality. */
export function bucketsToPoints(series: TrendSeries, bucketSeconds: number): TrendPoint[] {
  const half = (bucketSeconds * 1000) / 2;
  const out: TrendPoint[] = [];
  for (const b of series.buckets) {
    const v = bucketValue(b, series.dataType);
    if (v === null) continue;
    out.push({ t: Date.parse(b.ts) + half, v: series.dataType === 'bool' ? v === 1 : v, quality: bucketQuality(b) });
  }
  return out;
}

function TrendsTab({ equipment, live, registry, api, projectId }: {
  equipment: Equipment; live: LiveState; registry: Record<string, PlcTag>; api: EngineApi; projectId: string;
}) {
  const [alias, setAlias] = useState(equipment.primaryAlias);
  const [range, setRange] = useState<TrendRange>('1h');
  const [points, setPoints] = useState<TrendPoint[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [meta, setMeta] = useState<{ bucketSeconds: number; truncated: boolean } | null>(null);
  const tag = tagByAlias(live, alias);
  const tagId = tag?.tagId ?? registry[alias]?.tagId ?? null;
  const isBool = (tag?.dataType ?? registry[alias]?.dataType) === 'bool';

  useEffect(() => {
    setPoints([]);
    setError(null);
    if (!tagId) { setStatus('error'); setError('This signal has no tag in the project.'); return; }
    setStatus('loading');
    let cancelled = false;
    api.trends(projectId, [tagId], rangeWindow(range, Date.now())).then(
      (r) => {
        if (cancelled) return;
        const s = r.series[0];
        const hist = s ? bucketsToPoints(s, r.bucketSeconds) : [];
        setPoints((live) => mergePoints(hist, live));
        setMeta({ bucketSeconds: r.bucketSeconds, truncated: Boolean(s?.truncated) });
        setStatus('ready');
      },
      (e: Error) => { if (!cancelled) { setStatus('error'); setError(e.message); } },
    );
    return () => { cancelled = true; };
  }, [api, projectId, tagId, range]);

  // Append live WebSocket points as they arrive.
  const livePoint = tag ? toPoint(tag) : null;
  useEffect(() => {
    if (!livePoint) return;
    setPoints((prev) => (prev.length && prev[prev.length - 1].t >= livePoint.t ? prev : [...prev, livePoint].slice(-MAX_TREND_POINTS)));
  }, [livePoint?.t, livePoint?.v, livePoint?.quality]);

  return (
    <div>
      <div className="row gap">
        <label className="muted small" htmlFor="trend-signal">Signal</label>
        <select id="trend-signal" value={alias} onChange={(e) => setAlias(e.target.value)} data-testid="trend-select">
          {equipment.tags.map((r) => <option key={r.alias} value={r.alias}>{r.label} ({r.alias})</option>)}
        </select>
        <div className="seg" role="group" aria-label="Time range">
          {POPUP_RANGES.map((k) => (
            <button key={k} className={range === k ? 'seg-btn active' : 'seg-btn'} aria-pressed={range === k} onClick={() => setRange(k)}
                    data-testid={`popup-range-${k}`}>{TREND_RANGES.find((r) => r.key === k)!.label}</button>
          ))}
        </div>
        <span className="muted small">
          History{meta ? ` (${formatBucketSize(meta.bucketSeconds)} averages)` : ''} + live stream{meta?.truncated ? ' (history truncated)' : ''}
        </span>
      </div>
      {status === 'loading' && <div className="muted" data-testid="trend-loading">Loading history…</div>}
      {status === 'error' && <div className="error-text">{error}</div>}
      <TrendChart points={points} unit={tag?.engineeringUnit ?? registry[alias]?.engineeringUnit} isBool={isBool} />
    </div>
  );
}

function mergePoints(history: TrendPoint[], liveSoFar: TrendPoint[]): TrendPoint[] {
  const last = history.length ? history[history.length - 1].t : -Infinity;
  return [...history, ...liveSoFar.filter((p) => p.t > last)].slice(-MAX_TREND_POINTS);
}

function DiagnosticsTab({ equipment, live, registry }: { equipment: Equipment; live: LiveState; registry: Record<string, PlcTag> }) {
  const rows = useMemo(() => equipment.tags.map((ref) => ({ ref, tag: tagByAlias(live, ref.alias), cfg: registry[ref.alias] })), [equipment, live, registry]);
  return (
    <table className="kv-table">
      <thead>
        <tr><th>Signal</th><th>Tag ID</th><th>Area / Addr</th><th>Scaling</th><th>Loop (mA)</th><th>Wire-break diagnostic</th></tr>
      </thead>
      <tbody>
        {rows.map(({ ref, tag, cfg }) => {
          const sc = cfg?.scaling;
          const wb = wireBreakStatus(tag, cfg?.diagnostics);
          const mA = loopCurrentMa(tag, cfg?.diagnostics?.kind === '4-20mA' ? sc : null);
          const tagId = tag?.tagId ?? cfg?.tagId;
          return (
            <tr key={ref.alias} data-testid={`diag-row-${ref.role}`}>
              <td><div>{ref.label}</div><div className="muted mono small">{ref.alias}</div></td>
              <td className="mono small" data-testid="diag-tagid">{tagId ?? '—'}</td>
              <td className="mono small">{(tag?.area ?? cfg?.area)?.toUpperCase() ?? '—'} {tag?.address ?? cfg?.address ?? ''}</td>
              <td className="mono small" data-testid="diag-scaling">
                {sc ? `${sc.rawMin}..${sc.rawMax} -> ${sc.euMin}..${sc.euMax}${cfg?.engineeringUnit ? ' ' + cfg.engineeringUnit : ''}` : (cfg?.dataType === 'bool' || tag?.dataType === 'bool') ? 'Boolean (no scaling)' : '—'}
              </td>
              <td className="mono small">{mA === null ? '—' : mA.toFixed(2)}</td>
              <td><span className={`diag diag-${wb.tone}`} data-testid="diag-wirebreak">{wb.label}</span></td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function ControlTab({ equipment }: { equipment: Equipment }) {
  const actions = equipment.kind === 'pump' ? ['Start', 'Stop', 'Reset Fault'] : equipment.kind === 'valve' ? ['Open', 'Close', 'Stop'] : [];
  return (
    <div className="control-locked" data-testid="control-locked">
      <div className="lock-banner" role="note">🔒 {READ_ONLY_NOTICE}</div>
      <p className="muted">
        Space Automation SCADA Phase 1B is read-only supervision. The engine never writes to a PLC, and
        no command is sent from this screen. Operate {equipment.id} from the local panel or the authorised control system.
      </p>
      {actions.length > 0 && (
        <div className="row gap">
          {actions.map((a) => (
            <button key={a} className="btn" disabled aria-disabled="true" title={READ_ONLY_NOTICE} data-testid={`control-${a.toLowerCase().replace(/\s+/g, '-')}`}>
              {a}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
