// SpaceIoT Pump House process mimic: custom industrial SVG (no third-party symbols or logos).
import type { KeyboardEvent } from 'react';
import type { EquipmentAlarm } from '../lib/alarms';
import { formatValue } from '../lib/format';
import { tagByAlias, type LiveState } from '../lib/liveStore';
import { A, SUMP_HIGH_PCT, SUMP_LOW_PCT, pumpState, sumpReading, valveState, type PumpState, type ValveState } from '../lib/pumpHouse';
import type { LiveTag, PlcTag } from '../lib/types';
import { reasonText } from './QualityBadge';

interface Props {
  live: LiveState;
  registry: Record<string, PlcTag>; // by alias
  onSelect: (equipmentId: string) => void;
  /** Equipment id -> worst open alarm (Phase 2A); equipment without an entry has no alarm. */
  alarmed?: Record<string, EquipmentAlarm>;
}

const W = 1200;
const H = 640;

function clickable(id: string, onSelect: (id: string) => void, alarm?: EquipmentAlarm) {
  return {
    role: 'button',
    tabIndex: 0,
    'data-testid': `equip-${id}`,
    'data-alarm': alarm ? alarm.severity : undefined,
    'aria-label': alarm ? `Open ${id} details (${alarm.severity} alarm${alarm.unacked ? ', unacknowledged' : ''})` : `Open ${id} details`,
    className: alarm ? `equip equip-in-alarm${alarm.unacked ? ' equip-alarm-unack' : ''}` : 'equip',
    onClick: () => onSelect(id),
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        onSelect(id);
      }
    },
  };
}

// ─── Symbols ─────────────────────────────────────────────────────────────────

/** Alarm marker: a triangle with "!" in the severity colour; flashes while unacknowledged. */
function AlarmMarker({ id, x, y, alarm }: { id: string; x: number; y: number; alarm?: EquipmentAlarm }) {
  if (!alarm) return null;
  const cls = `alarm-ind sev-fill-${alarm.severity.toLowerCase()}${alarm.unacked ? ' alarm-ind-unack' : ''}${alarm.active ? '' : ' alarm-ind-cleared'}`;
  return (
    <g transform={`translate(${x} ${y})`} className={cls} data-testid={`alarm-ind-${id}`} data-severity={alarm.severity}
       data-unacked={alarm.unacked}>
      <title>{`${alarm.count} open alarm${alarm.count > 1 ? 's' : ''} · ${alarm.severity}${alarm.unacked ? ' · unacknowledged' : ''}`}</title>
      <path d="M 0 -11 L 11 9 L -11 9 Z" className="alarm-ind-shape" />
      <text y={6} textAnchor="middle" className="alarm-ind-text">!</text>
    </g>
  );
}

function Pump({ id, x, y, state, onSelect, alarm }: { id: string; x: number; y: number; state: PumpState; onSelect: (id: string) => void; alarm?: EquipmentAlarm }) {
  return (
    <g {...clickable(id, onSelect, alarm)} transform={`translate(${x} ${y})`} data-state={state}>
      <rect x={-56} y={-62} width={112} height={142} rx={8} className="equip-hit" />
      <AlarmMarker id={id} x={44} y={-50} alarm={alarm} />
      {/* motor */}
      <rect x={-20} y={-58} width={40} height={22} rx={3} className={`pump-motor pump-${state.toLowerCase()}`} />
      <line x1={0} y1={-36} x2={0} y2={-30} className="pump-shaft" />
      {/* volute casing + outlet nozzle */}
      <path d="M 0 -30 A 30 30 0 1 1 -0.1 -30 Z" className={`pump-casing pump-${state.toLowerCase()}`} />
      <g className={state === 'RUNNING' ? 'impeller spinning' : 'impeller'}>
        {[0, 120, 240].map((a) => (
          <path key={a} d="M 0 0 Q 10 -8 4 -20" transform={`rotate(${a})`} className="impeller-blade" />
        ))}
        <circle r={4} className="impeller-hub" />
      </g>
      {/* base */}
      <path d="M -30 36 L 30 36 L 36 44 L -36 44 Z" className="pump-base" />
      <text y={62} textAnchor="middle" className="equip-label">{id}</text>
      <text y={76} textAnchor="middle" className={`equip-state state-${state.toLowerCase()}`} data-testid={`state-${id}`}>{state}</text>
    </g>
  );
}

function Valve({ id, x, y, state, onSelect, alarm }: { id: string; x: number; y: number; state: ValveState; onSelect: (id: string) => void; alarm?: EquipmentAlarm }) {
  const s = state.toLowerCase();
  return (
    <g {...clickable(id, onSelect, alarm)} transform={`translate(${x} ${y})`} data-state={state}>
      <rect x={-46} y={-58} width={92} height={110} rx={8} className="equip-hit" />
      <AlarmMarker id={id} x={34} y={-46} alarm={alarm} />
      {/* actuator */}
      <rect x={-14} y={-50} width={28} height={22} rx={3} className={`valve-act valve-${s}`} />
      <text y={-35} textAnchor="middle" className="valve-m">M</text>
      <line x1={0} y1={-28} x2={0} y2={-14} className="pump-shaft" />
      {/* body: bowtie + disc */}
      <path d="M -22 -14 L 22 14 L 22 -14 L -22 14 Z" className={`valve-body valve-${s}`} />
      <line x1={0} y1={-14} x2={0} y2={14} className="valve-disc" transform={state === 'OPEN' ? 'rotate(90)' : state === 'TRAVEL' ? 'rotate(45)' : undefined} />
      <text y={32} textAnchor="middle" className="equip-label">{id}</text>
      <text y={46} textAnchor="middle" className={`equip-state state-${s}`} data-testid={`state-${id}`}>{state}</text>
    </g>
  );
}

function Plate({ id, x, y, title, tag, onSelect, alarm }: { id: string; x: number; y: number; title: string; tag?: LiveTag; onSelect: (id: string) => void; alarm?: EquipmentAlarm }) {
  const q = tag?.quality ?? 'STALE';
  const reason = tag ? (q === 'GOOD' ? null : q === 'UNCERTAIN' ? tag.qualityReason : reasonText(tag.qualityReason)) : 'NO DATA';
  const value = tag && typeof tag.value === 'number' ? tag.value : null;
  return (
    <g {...clickable(id, onSelect, alarm)} transform={`translate(${x} ${y})`} data-quality={q}>
      <rect width={168} height={70} rx={6} className={`plate plate-${q.toLowerCase()}${alarm ? ` plate-alarm sev-stroke-${alarm.severity.toLowerCase()}` : ''}`} />
      <AlarmMarker id={id} x={154} y={16} alarm={alarm} />
      <text x={10} y={18} className="plate-title">{id} · {title}</text>
      <text x={10} y={46} className="plate-value" data-testid={`value-${id}`}>
        {value === null ? '—' : formatValue(value)}
        <tspan className="plate-unit"> {tag?.engineeringUnit ?? ''}</tspan>
      </text>
      <rect x={10} y={53} width={q === 'GOOD' ? 40 : 40 + (reason ? reason.length * 6 : 0)} height={13} rx={3} className={`plate-q plate-q-${q.toLowerCase()}`} />
      <text x={14} y={63} className="plate-q-text" data-testid={`quality-${id}`}>{q}{reason ? ` · ${reason}` : ''}</text>
    </g>
  );
}

// ─── Mimic ───────────────────────────────────────────────────────────────────

export function PumpHouseMimic({ live, registry, onSelect, alarmed = {} }: Props) {
  const t = (alias: string) => tagByAlias(live, alias);
  const pumps: [string, PumpState, number][] = [
    ['P-01', pumpState(t(A.p1Run), t(A.p1Fault)), 440],
    ['P-02', pumpState(t(A.p2Run), t(A.p2Fault)), 620],
    ['P-03', pumpState(t(A.p3Run), t(A.p3Fault)), 800],
  ];
  const v1 = valveState(t(A.v1Open), t(A.v1Closed));
  const v2 = valveState(t(A.v2Open), t(A.v2Closed));
  const flowing = pumps.some(([, s]) => s === 'RUNNING');
  const sump = sumpReading(t(A.sumpLevel), registry[A.sumpLevel]?.scaling);

  // Sump geometry
  const sx = 60, sy = 300, sw = 250, sh = 280;
  const fillH = sump.pct === null ? 0 : (sump.pct / 100) * (sh - 8);
  const fillTone = sump.quality === 'GOOD' ? 'water' : sump.quality === 'UNCERTAIN' ? 'water-uncertain' : sump.quality === 'BAD' ? 'water-bad' : 'water-stale';
  const lowY = sy + sh - 4 - (SUMP_LOW_PCT / 100) * (sh - 8);
  const highY = sy + sh - 4 - (SUMP_HIGH_PCT / 100) * (sh - 8);
  const flowCls = (on: boolean) => (on ? 'pipe-flow flowing' : 'pipe-flow');

  const anyLiveTag = Object.keys(live.tags).length > 0;
  const demoTagsPresent = Boolean(live.byAlias[A.p1Run] || live.byAlias[A.sumpLevel]);

  return (
    <div className="mimic-wrap">
      {!anyLiveTag && (
        <div className="mimic-note" data-testid="mimic-empty">
          This project has no PLC tags yet, so every symbol shows STALE. Click <b>Create Demo Pump House</b> to add the
          PH-01 Modbus TCP PLC profile and tags, then <b>Start Simulator</b>.
        </div>
      )}
      {anyLiveTag && !demoTagsPresent && (
        <div className="mimic-note">This project's aliases do not match the Pump House template (PH01.*). Use the Live Tags view, or create the demo Pump House.</div>
      )}
      <svg className="mimic" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Pump House process mimic" data-testid="pump-house-mimic">
        <defs>
          <linearGradient id="waterGrad" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stopColor="#38bdf8" stopOpacity="0.95" />
            <stop offset="1" stopColor="#0c4a6e" stopOpacity="0.95" />
          </linearGradient>
          <pattern id="grid" width="40" height="40" patternUnits="userSpaceOnUse">
            <path d="M 40 0 L 0 0 0 40" className="mimic-grid" />
          </pattern>
        </defs>
        <rect width={W} height={H} fill="url(#grid)" />
        <text x={24} y={34} className="mimic-title">PH-01 MAIN PUMPING STATION</text>
        <text x={24} y={54} className="mimic-sub">SpaceIoT · Space Automation SCADA · Process overview</text>

        {/* ── Pipes (drawn first) ── */}
        {/* suction header from sump to pumps */}
        <path d={`M ${sx + sw} 540 H 820`} className="pipe" />
        <path d={`M ${sx + sw} 540 H 820`} className={flowCls(flowing)} />
        {pumps.map(([id, state, px]) => (
          <g key={`s-${id}`}>
            <path d={`M ${px} 540 V 474`} className="pipe" />
            <path d={`M ${px} 540 V 474`} className={flowCls(state === 'RUNNING')} />
            <path d={`M ${px + 30} 420 H ${px + 44} V 170`} className="pipe" />
            <path d={`M ${px + 30} 420 H ${px + 44} V 170`} className={flowCls(state === 'RUNNING')} />
          </g>
        ))}
        {/* discharge header + two outlet lines through the MBFVs */}
        <path d="M 484 170 H 1170" className="pipe pipe-header" />
        <path d="M 484 170 H 1170" className={flowCls(flowing && v1 === 'OPEN')} />
        <path d="M 900 170 V 300 H 1170" className="pipe" />
        <path d="M 900 170 V 300 H 1170" className={flowCls(flowing && v2 === 'OPEN')} />
        <text x={1168} y={160} textAnchor="end" className="pipe-label">TO DISTRIBUTION ▶</text>
        <text x={1168} y={290} textAnchor="end" className="pipe-label">TO RESERVOIR ▶</text>
        <text x={322} y={530} className="pipe-label">SUCTION HEADER</text>
        <text x={500} y={160} className="pipe-label">DISCHARGE HEADER</text>

        {/* ── Sump / wet well ── */}
        <g {...clickable('SUMP-01', onSelect, alarmed['SUMP-01'])} data-quality={sump.quality}>
          <rect x={sx - 6} y={sy - 30} width={sw + 12} height={sh + 40} rx={8} className="equip-hit" />
          <AlarmMarker id="SUMP-01" x={sx + sw - 14} y={sy - 14} alarm={alarmed['SUMP-01']} />
          <rect x={sx} y={sy} width={sw} height={sh} rx={4} className="tank" />
          <rect x={sx + 4} y={sy + sh - 4 - fillH} width={sw - 8} height={fillH} className={`tank-fill ${fillTone}`} data-testid="sump-fill" />
          <line x1={sx} x2={sx + sw} y1={highY} y2={highY} className="tank-mark" />
          <line x1={sx} x2={sx + sw} y1={lowY} y2={lowY} className="tank-mark" />
          <text x={sx + sw - 6} y={highY - 4} textAnchor="end" className="tank-mark-text">H {SUMP_HIGH_PCT}%</text>
          <text x={sx + sw - 6} y={lowY - 4} textAnchor="end" className="tank-mark-text">L {SUMP_LOW_PCT}%</text>
          <text x={sx + sw / 2} y={sy - 10} textAnchor="middle" className="equip-label">SUMP / WET WELL</text>
          <text x={sx + sw / 2} y={sy + 46} textAnchor="middle" className="tank-readout" data-testid="sump-level">
            {sump.level === null ? '— m' : `${sump.level.toFixed(2)} m`}
          </text>
          <text x={sx + sw / 2} y={sy + 70} textAnchor="middle" className="tank-readout-sub">
            {sump.pct === null ? '— %' : `${sump.pct.toFixed(1)} %`} · {sump.quality === 'NO_DATA' ? 'STALE' : sump.quality}
          </text>
          {/* alarm lamps */}
          <g transform={`translate(${sx + 14} ${sy + 92})`}>
            <circle r={8} className={sump.high ? 'lamp lamp-alarm' : 'lamp'} data-testid="sump-high" data-on={sump.high} />
            <text x={14} y={4} className="lamp-text">HIGH</text>
            <circle cy={24} r={8} className={sump.low ? 'lamp lamp-alarm' : 'lamp'} data-testid="sump-low" data-on={sump.low} />
            <text x={14} y={28} className="lamp-text">LOW</text>
          </g>
        </g>

        {/* ── Pumps ── */}
        {pumps.map(([id, state, px]) => <Pump key={id} id={id} x={px} y={430} state={state} onSelect={onSelect} alarm={alarmed[id]} />)}

        {/* ── Valves ── */}
        <Valve id="MBFV-01" x={1010} y={170} state={v1} onSelect={onSelect} alarm={alarmed['MBFV-01']} />
        <Valve id="MBFV-02" x={1000} y={300} state={v2} onSelect={onSelect} alarm={alarmed['MBFV-02']} />

        {/* ── Instrument tapping points ── */}
        <line x1={760} y1={170} x2={760} y2={128} className="tap" />
        <circle cx={760} cy={122} r={8} className="tap-bubble" />
        <line x1={1110} y1={170} x2={1110} y2={128} className="tap" />
        <circle cx={1110} cy={122} r={8} className="tap-bubble" />

        {/* ── Live instrument value plates ── */}
        <Plate id="PT-101" x={676} y={44} title="Disch. Pressure" tag={t(A.pressure)} onSelect={onSelect} alarm={alarmed['PT-101']} />
        <Plate id="FT-101" x={1020} y={44} title="Header Flow" tag={t(A.flow)} onSelect={onSelect} alarm={alarmed['FT-101']} />
        <Plate id="LT-101" x={sx + 40} y={200} title="Sump Level" tag={t(A.sumpLevel)} onSelect={onSelect} alarm={alarmed['LT-101']} />
        <Plate id="IT-01" x={356} y={556} title="Motor Current" tag={t(A.p1Current)} onSelect={onSelect} alarm={alarmed['IT-01']} />
        <Plate id="IT-02" x={536} y={556} title="Motor Current" tag={t(A.p2Current)} onSelect={onSelect} alarm={alarmed['IT-02']} />
        <Plate id="IT-03" x={716} y={556} title="Motor Current" tag={t(A.p3Current)} onSelect={onSelect} alarm={alarmed['IT-03']} />
      </svg>
      <div className="legend">
        <span><i className="dot dot-running" /> RUNNING</span>
        <span><i className="dot dot-stopped" /> STOPPED</span>
        <span><i className="dot dot-fault" /> FAULT</span>
        <span><i className="dot dot-stale" /> STALE</span>
        <span><i className="dot dot-alarm" /> ALARM (flashing = unacknowledged)</span>
        <span className="legend-hint">Click any pump, valve, sump or instrument for details.</span>
      </div>
    </div>
  );
}
