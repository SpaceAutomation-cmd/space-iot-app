'use client';

/**
 * Live SLD / Process Mimic canvas (SVG). Read-only: a controller card opens
 * /scada/controllers/<id> (where role-gated, interlocked controls live), a well card opens
 * /scada/ground-monitoring. Zoom In / Zoom Out / Reset, and drag to pan.
 *
 * Every value is drawn as SVG text (React escapes it): no HTML strings. Channel labels are the
 * controller's own configured tags or "Unconfigured"; unavailable values are "—".
 */
import { memo, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Maximize, ZoomIn, ZoomOut } from 'lucide-react';
import {
  AssetHealth, ChannelBadge, Freshness, HEALTH_COLORS, SldTopology, fmtNum, wellLevelScale,
} from '@/lib/assetOverview';
import { SldCardLayout, SldLine, clip, layoutSld, SLD } from '@/lib/sldLayout';

const MIN_SCALE = 0.4;
const MAX_SCALE = 2.5;
const STEP = 1.25;

const linkFreshness = (link: string): Freshness => (link === 'live' ? 'LIVE' : link === 'stale' ? 'STALE' : link === 'offline' ? 'OFFLINE' : 'NO DATA');
const FRESH_COLORS: Record<Freshness, string> = { LIVE: HEALTH_COLORS.online, STALE: HEALTH_COLORS.stale, OFFLINE: HEALTH_COLORS.offline, 'NO DATA': HEALTH_COLORS.nodata };
const TONE_COLORS: Record<ChannelBadge['tone'], string> = { on: '#059669', off: '#64748b', value: '#0f172a', none: '#94a3b8' };

function Badge({ x, y, text, color }: { x: number; y: number; text: string; color: string }) {
  const w = Math.max(34, text.length * 6.2 + 10);
  return (
    <g>
      <rect x={x - w} y={y} width={w} height={16} rx={8} fill={color} />
      <text x={x - w / 2} y={y + 11.5} textAnchor="middle" fontSize={9.5} fontWeight={700} fill="#fff">{text}</text>
    </g>
  );
}

function ControllerCardView({ card, onOpen }: { card: SldCardLayout; onOpen: () => void }) {
  const c = card.controller!;
  const fresh = linkFreshness(c.link);
  const stroke = HEALTH_COLORS[c.health];
  const channels = card.channels ?? [];
  const colW = (card.w - 16) / SLD.CH_PER_ROW;
  return (
    <g
      role="link"
      tabIndex={0}
      aria-label={`${c.name}: ${fresh}${c.activeAlarms ? `, ${c.activeAlarms} active alarms` : ''}. Open controller.`}
      className="sld-card cursor-pointer focus:outline-none"
      onClick={onOpen}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(); } }}
    >
      <title>{c.assetId ? `${c.name} (${c.assetId})` : c.name}</title>
      <rect x={card.x} y={card.y} width={card.w} height={card.h} rx={10} className="fill-white dark:fill-slate-900" stroke={stroke} strokeWidth={2} />
      <text x={card.x + 10} y={card.y + 18} fontSize={12} fontWeight={700} className="fill-slate-900 dark:fill-slate-100">{clip(c.name, 22)}</text>
      <Badge x={card.x + card.w - 8} y={card.y + 6} text={fresh} color={FRESH_COLORS[fresh]} />
      <text x={card.x + 10} y={card.y + 34} fontSize={10} className="fill-slate-500 dark:fill-slate-400">{clip(c.assetId ?? '4G controller', 22)}</text>
      <text x={card.x + card.w - 10} y={card.y + 34} fontSize={10} textAnchor="end" fontWeight={c.activeAlarms ? 700 : 400} fill={c.activeAlarms ? HEALTH_COLORS.alarm : '#64748b'}>
        {c.activeAlarms ? `${c.activeAlarms} active alarm${c.activeAlarms === 1 ? '' : 's'}` : 'No active alarms'}
      </text>
      <line x1={card.x + 8} x2={card.x + card.w - 8} y1={card.y + SLD.CTRL_HEAD_H - 14} y2={card.y + SLD.CTRL_HEAD_H - 14} stroke="#e2e8f0" />
      {channels.length === 0 && (
        <text x={card.x + 10} y={card.y + SLD.CTRL_HEAD_H + 2} fontSize={10} className="fill-slate-500">No I/O channels reported or configured</text>
      )}
      {channels.map((ch, i) => {
        const col = i % SLD.CH_PER_ROW;
        const row = Math.floor(i / SLD.CH_PER_ROW);
        const x = card.x + 8 + col * colW;
        const y = card.y + SLD.CTRL_HEAD_H + row * SLD.CH_ROW_H;
        return (
          <g key={`${ch.code}`}>
            <title>{`${ch.code} · ${ch.label}: ${ch.value}`}</title>
            <text x={x} y={y + 2} fontSize={9.5} fontWeight={700} className="fill-slate-600 dark:fill-slate-300">{ch.code}</text>
            <text x={x + 26} y={y + 2} fontSize={9.5} fill={ch.configured ? '#334155' : '#94a3b8'} fontStyle={ch.configured ? 'normal' : 'italic'}>{clip(ch.label, 9)}</text>
            <text x={x + colW - 6} y={y + 2} fontSize={9.5} fontWeight={600} textAnchor="end" fill={TONE_COLORS[ch.tone]}>{clip(ch.value, 9)}</text>
          </g>
        );
      })}
      {!!card.hiddenChannels && (
        <text x={card.x + 10} y={card.y + card.h - 10} fontSize={9.5} className="fill-slate-500">+{card.hiddenChannels} more channels (open controller)</text>
      )}
    </g>
  );
}

function WellCardView({ card, onOpen }: { card: SldCardLayout; onOpen: () => void }) {
  const w = card.well!;
  const r = w.reading;
  const stroke = HEALTH_COLORS[w.health];
  const level = wellLevelScale(r?.water_level_bgl_m);
  const casing = { x: card.x + 12, y: card.y + 32, w: 26, h: 74 };
  const waterH = level ? (casing.h * level.pct) / 100 : 0;
  const faultText = w.fault ? [r?.level_status, r?.temperature_status].filter((s) => s && !/^(ok|valid|normal|good)$/i.test(s)).join(', ') : '';
  return (
    <g
      role="link"
      tabIndex={0}
      aria-label={`Groundwater well ${w.name}: ${w.freshness}${w.fault ? ', sensor fault' : ''}. Open Ground Monitoring.`}
      className="sld-card cursor-pointer focus:outline-none"
      onClick={onOpen}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(); } }}
    >
      <title>{w.name}</title>
      <rect x={card.x} y={card.y} width={card.w} height={card.h} rx={10} className="fill-white dark:fill-slate-900" stroke={stroke} strokeWidth={2} />
      <text x={card.x + 10} y={card.y + 18} fontSize={12} fontWeight={700} className="fill-slate-900 dark:fill-slate-100">{clip(w.name, 20)}</text>
      <Badge x={card.x + card.w - 8} y={card.y + 6} text={w.freshness} color={FRESH_COLORS[w.freshness]} />
      {/* Well casing; the water line only when a reading exists (scale labelled, never assumed depth). */}
      <rect x={casing.x} y={casing.y} width={casing.w} height={casing.h} rx={3} className="fill-slate-200 stroke-slate-400 dark:fill-slate-800 dark:stroke-slate-600" strokeWidth={1.5} data-testid="sld-well-casing" />
      {level && <rect x={casing.x + 2} y={casing.y + casing.h - waterH} width={casing.w - 4} height={Math.max(0, waterH - 2)} fill="#38bdf8" opacity={w.freshness === 'LIVE' ? 0.9 : 0.45} />}
      <text x={casing.x + casing.w / 2} y={casing.y + casing.h + 10} fontSize={8} textAnchor="middle" className="fill-slate-500 dark:fill-slate-400">{level ? `0–${level.scaleM} m` : 'no data'}</text>
      <text x={card.x + 50} y={card.y + 44} fontSize={10} className="fill-slate-600 dark:fill-slate-300">Level</text>
      <text x={card.x + card.w - 10} y={card.y + 44} fontSize={11} fontWeight={700} textAnchor="end" className="fill-slate-900 dark:fill-slate-100">
        {fmtNum(r?.water_level_bgl_m, 2, 'm BGL')}{level?.aboveGround ? ' (above ground)' : ''}
      </text>
      <text x={card.x + 50} y={card.y + 62} fontSize={10} className="fill-slate-600 dark:fill-slate-300">Temperature</text>
      <text x={card.x + card.w - 10} y={card.y + 62} fontSize={11} textAnchor="end" className="fill-slate-900 dark:fill-slate-100">{fmtNum(r?.temperature_c, 1, '°C')}</text>
      <text x={card.x + 50} y={card.y + 80} fontSize={10} className="fill-slate-600 dark:fill-slate-300">Signal</text>
      <text x={card.x + card.w - 10} y={card.y + 80} fontSize={11} textAnchor="end" className="fill-slate-900 dark:fill-slate-100">{fmtNum(r?.signal_csq, 0, 'CSQ')}</text>
      {w.fault
        ? <Badge x={card.x + card.w - 8} y={card.y + 92} text={clip(`FAULT ${faultText}`, 26)} color={HEALTH_COLORS.alarm} />
        : <text x={card.x + card.w - 10} y={card.y + 104} fontSize={9.5} textAnchor="end" className="fill-slate-500 dark:fill-slate-400">{r ? 'Sensors OK' : 'No reading since start-up'}</text>}
    </g>
  );
}

/**
 * The overview recomputes every second (freshness clock) and on every live batch. A card re-renders
 * only when what it draws changed (position or its view data), not on every tick.
 */
const cardSignature = (c: SldCardLayout) => JSON.stringify([c.x, c.y, c.w, c.h, c.controller, c.well, c.channels, c.hiddenChannels]);
type CardProps = { card: SldCardLayout; onOpen: () => void };
const sameCard = (a: CardProps, b: CardProps) => a.card.key === b.card.key && cardSignature(a.card) === cardSignature(b.card);
const ControllerCard = memo(ControllerCardView, sameCard);
const WellCard = memo(WellCardView, sameCard);

const flowClass = (h: AssetHealth) => (h === 'online' || h === 'stale' ? 'sld-flow' : '');

const cardHealth = (card: SldCardLayout): AssetHealth => (card.controller?.health ?? card.well?.health ?? 'nodata') as AssetHealth;

/** One straight connector (bus, trunk, rail or feeder). */
function Wire({ l, health, width, testId }: { l: SldLine; health: AssetHealth; width: number; testId?: string }) {
  return <line x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2} stroke={HEALTH_COLORS[health]} strokeWidth={width} strokeLinecap="round" className={flowClass(health)} data-testid={testId} />;
}

export function SldCanvas({ topology }: { topology: SldTopology }) {
  const router = useRouter();
  const layout = useMemo(() => layoutSld(topology), [topology]);
  const [view, setView] = useState({ scale: 1, tx: 0, ty: 0 });
  const drag = useRef<{ x: number; y: number; tx: number; ty: number } | null>(null);

  const zoom = (factor: number) => setView((v) => ({ ...v, scale: Math.min(MAX_SCALE, Math.max(MIN_SCALE, v.scale * factor)) }));
  const reset = () => setView({ scale: 1, tx: 0, ty: 0 });

  return (
    <div className="relative overflow-hidden rounded-2xl border border-border/50 bg-slate-50 dark:bg-slate-950">
      <div className="absolute right-3 top-3 z-10 flex gap-1" role="toolbar" aria-label="Diagram view">
        <button type="button" onClick={() => zoom(STEP)} aria-label="Zoom in" className="rounded-lg border border-border/60 bg-card p-1.5 hover:bg-muted"><ZoomIn className="h-4 w-4" aria-hidden="true" /></button>
        <button type="button" onClick={() => zoom(1 / STEP)} aria-label="Zoom out" className="rounded-lg border border-border/60 bg-card p-1.5 hover:bg-muted"><ZoomOut className="h-4 w-4" aria-hidden="true" /></button>
        <button type="button" onClick={reset} aria-label="Reset view" className="rounded-lg border border-border/60 bg-card p-1.5 hover:bg-muted"><Maximize className="h-4 w-4" aria-hidden="true" /></button>
      </div>
      <svg
        role="img"
        aria-label={`Single-line diagram: ${topology.title}`}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        className="block h-[70vh] min-h-[24rem] w-full touch-none select-none"
        preserveAspectRatio="xMidYMin meet"
        onPointerDown={(e) => {
          if ((e.target as Element).closest?.('.sld-card')) return;
          drag.current = { x: e.clientX, y: e.clientY, tx: view.tx, ty: view.ty };
          (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d) return;
          setView((v) => ({ ...v, tx: d.tx + (e.clientX - d.x) / v.scale, ty: d.ty + (e.clientY - d.y) / v.scale }));
        }}
        onPointerUp={() => { drag.current = null; }}
        onPointerLeave={() => { drag.current = null; }}
      >
        <g transform={`scale(${view.scale}) translate(${view.tx} ${view.ty})`}>
          {layout.buses.map((bus) => (
            <g key={bus.key}>
              <text x={bus.x1} y={bus.top + 22} fontSize={13} fontWeight={700} className="fill-slate-700 dark:fill-slate-200">
                <title>{bus.label}</title>
                {clip(bus.label, Math.max(24, Math.floor((bus.x2 - bus.x1) / 7.5)))}
              </text>
              <Wire l={{ x1: bus.x1, y1: bus.y, x2: bus.x2, y2: bus.y }} health={bus.health} width={6} />
              {bus.sites.map((s) => (
                <g key={s.key} data-testid="sld-site">
                  <Wire l={{ x1: s.x + s.w / 2, y1: bus.y, x2: s.x + s.w / 2, y2: s.y }} health={s.health} width={3} />
                  {s.trunk && <Wire l={s.trunk} health={s.health} width={3} testId="sld-trunk" />}
                  {s.rail && <Wire l={s.rail} health={s.health} width={3} testId="sld-rail" />}
                  {s.rowBuses.map((b, i) => <Wire key={`b${i}`} l={b} health={s.health} width={4} testId="sld-distribution-bus" />)}
                  {s.feeders.map((f, i) => <Wire key={`f${i}`} l={f} health={s.cards[i] ? cardHealth(s.cards[i]) : s.health} width={2.5} testId="sld-feeder" />)}
                  <rect x={s.x} y={s.y} width={s.w} height={s.h} rx={8} fill={HEALTH_COLORS[s.health]} />
                  <text x={s.x + s.w / 2} y={s.y + 19} fontSize={11.5} fontWeight={700} textAnchor="middle" fill="#fff">
                    <title>{s.label}</title>
                    {clip(s.label, 30)}
                  </text>
                  {!s.cards.length && <text x={s.x + s.w / 2} y={s.y + s.h + 22} fontSize={10} textAnchor="middle" className="fill-slate-500 dark:fill-slate-400">No controllers or wells at this site</text>}
                  {s.cards.map((card) => (card.kind === 'controller'
                    ? <ControllerCard key={card.key} card={card} onOpen={() => router.push(`/scada/controllers/${encodeURIComponent(card.controller!.id)}`)} />
                    : <WellCard key={card.key} card={card} onOpen={() => router.push('/scada/ground-monitoring')} />))}
                </g>
              ))}
            </g>
          ))}
        </g>
      </svg>
    </div>
  );
}

export default SldCanvas;
