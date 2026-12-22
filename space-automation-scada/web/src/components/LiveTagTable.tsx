import { useMemo, useState } from 'react';
import { formatRaw, formatTime, formatValue } from '../lib/format';
import type { LiveState } from '../lib/liveStore';
import type { Area, PlcTag, Quality } from '../lib/types';
import { QualityBadge } from './QualityBadge';

interface Props {
  live: LiveState;
  registry: Record<string, PlcTag>; // by alias
}

/** All project tags: searchable by tag id / alias / description, filterable by area and quality. */
export function LiveTagTable({ live, registry }: Props) {
  const [query, setQuery] = useState('');
  const [area, setArea] = useState<Area | ''>('');
  const [quality, setQuality] = useState<Quality | ''>('');

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return Object.values(live.tags)
      .filter((t) => !area || t.area === area)
      .filter((t) => !quality || t.quality === quality)
      .filter((t) => !q || t.tagId.toLowerCase().includes(q) || t.alias.toLowerCase().includes(q)
        || (registry[t.alias]?.description ?? '').toLowerCase().includes(q))
      .sort((a, b) => a.deviceId.localeCompare(b.deviceId) || a.area.localeCompare(b.area) || a.address - b.address);
  }, [live.tags, registry, query, area, quality]);

  const total = Object.keys(live.tags).length;
  return (
    <div className="panel">
      <div className="row gap wrap">
        <input className="input grow" type="search" placeholder="Search tag ID, alias or description…" value={query}
               onChange={(e) => setQuery(e.target.value)} aria-label="Search tags" data-testid="tag-search" />
        <select value={area} onChange={(e) => setArea(e.target.value as Area | '')} aria-label="Area filter" data-testid="tag-area">
          <option value="">All areas</option>
          <option value="di">DI</option>
          <option value="do">DO</option>
          <option value="ai">AI</option>
        </select>
        <select value={quality} onChange={(e) => setQuality(e.target.value as Quality | '')} aria-label="Quality filter" data-testid="tag-quality">
          <option value="">All qualities</option>
          <option value="GOOD">GOOD</option>
          <option value="UNCERTAIN">UNCERTAIN</option>
          <option value="BAD">BAD</option>
          <option value="STALE">STALE</option>
        </select>
        <span className="muted small" data-testid="tag-count">{rows.length} / {total} tags</span>
      </div>
      <div className="table-scroll">
        <table className="data-table" data-testid="live-tag-table">
          <thead>
            <tr><th>Tag ID</th><th>Alias</th><th>Area</th><th>Raw</th><th>Scaled Value</th><th>Unit</th><th>Quality</th><th>Updated At</th></tr>
          </thead>
          <tbody>
            {rows.map((t) => (
              <tr key={t.tagId}>
                <td className="mono small">{t.tagId}</td>
                <td className="mono">{t.alias}{t.simulation ? <span className="sim-flag">SIM</span> : null}</td>
                <td>{t.area.toUpperCase()} {t.address}</td>
                <td className="mono">{formatRaw(t.raw)}</td>
                <td className="mono strong">{formatValue(t.value)}</td>
                <td>{t.engineeringUnit ?? ''}</td>
                <td><QualityBadge quality={t.quality} reason={t.qualityReason} /></td>
                <td className="mono small">{formatTime(t.sourceTime ?? t.receivedAt)}</td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr><td colSpan={8} className="muted center">{total ? 'No tag matches these filters.' : 'No tags yet. Create the demo Pump House or sync a PLC profile.'}</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
