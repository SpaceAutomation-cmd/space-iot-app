// Phase 3A Electrical & Health tab for the VIDC lift irrigation pump house: 6.6 kV HT single-line diagram,
// power & APFC card against the 2.15 MW tender cap, PT100 temperature scanner matrix, 110 V DCDB and
// 415 V LT annunciators, and the forced water lubrication & cooling strip. Read-only supervision.
import type { ReactNode } from 'react';
import { tagByAlias, type LiveState } from '../lib/liveStore';
import type { PlcTag } from '../lib/types';
import {
  BEARING_HIGH_C, BEARING_TRIP_C, BREAKERS, DC_OVER_V, DC_UNDER_V, PF_LOW_ALARM, PF_TARGET, POWER_CAP_MW, PT100_POINTS, V,
  VIDC_PUMPS, WINDING_HIGH_C, WINDING_TRIP_C, bool, breakerState, busEnergised, dcLevel, interlockOk, isVidcRegistry, num, pfLevel,
  powerLevel, tempLevel, type BreakerId, type BreakerState,
} from '../lib/vidc';

interface Props {
  live: LiveState;
  registry: Record<string, PlcTag>;
}

function fmt(v: number | null, digits = 1, unit = ''): string {
  return v === null ? '—' : `${v.toFixed(digits)}${unit ? ` ${unit}` : ''}`;
}

export function VidcElectricalView({ live, registry }: Props) {
  if (!isVidcRegistry(registry)) {
    return (
      <div className="trend-empty" data-testid="vidc-empty">
        This project has no VIDC electrical, PT100 or DCDB tags. Use <b>Create VIDC Pump House</b> to build the VIDC lift
        irrigation pump house (6.6 kV HT switchgear, APFC, PT100 scanner, 110 V DCDB) and start its simulator.
      </div>
    );
  }
  const n = (alias: string) => num(tagByAlias(live, alias));
  const b = (alias: string) => bool(tagByAlias(live, alias));
  return (
    <div className="vidc-view" data-testid="vidc-electrical">
      <div className="vidc-top">
        <section className="panel vidc-sld-panel">
          <h2 className="panel-title">6.6 kV HT single-line diagram</h2>
          <HtSld n={n} b={b} />
        </section>
        <PowerCard n={n} b={b} />
      </div>
      <Pt100Matrix n={n} b={b} />
      <div className="vidc-bottom">
        <DcdbPanel n={n} b={b} />
        <LtPanel n={n} b={b} />
      </div>
      <LubeStrip n={n} b={b} />
    </div>
  );
}

type Num = (alias: string) => number | null;
type Bool = (alias: string) => boolean | null;

// ─── HT single-line diagram ──────────────────────────────────────────────────

const BREAKER_TEXT: Record<BreakerState, string> = { closed: 'CLOSED', open: 'OPEN', tripped: 'TRIPPED', unknown: '?' };

function HtSld({ n, b }: { n: Num; b: Bool }) {
  const state = (id: BreakerId) => breakerState(b(V.breaker(id, 'Closed')), b(V.breaker(id, 'AutoTrip')));
  const closed = (id: BreakerId) => b(V.breaker(id, 'Closed'));
  const bus = busEnergised(closed('INC01'), closed('BC01'), closed('INC02'));
  const ilk = interlockOk(b(V.interlock), BREAKERS.map((br) => closed(br.id)));
  const feeders = [{ n: 1, x: 110, bus: 'a' }, { n: 2, x: 250, bus: 'a' }, { n: 3, x: 470, bus: 'b' }, { n: 4, x: 610, bus: 'b' }] as const;
  const live = (on: boolean) => (on ? 'sld-live' : 'sld-dead');
  const inc = (id: BreakerId, x: number, label: string) => {
    const st = state(id);
    const feeding = st === 'closed';
    return (
      <g data-testid={`vcb-${id}`} data-state={st}>
        <text x={x} y={14} textAnchor="middle" className="sld-label">{label} 6.6 kV</text>
        <line x1={x} y1={20} x2={x} y2={50} className="sld-line sld-live" />
        <rect x={x - 16} y={50} width={32} height={30} rx={3} className={`sld-vcb sld-vcb-${st}`} />
        <text x={x} y={69} textAnchor="middle" className="sld-vcb-text">VCB</text>
        <line x1={x} y1={80} x2={x} y2={130} className={`sld-line ${live(feeding)}`} />
        <text x={x + 22} y={70} className={`sld-state sld-state-${st}`}>{BREAKER_TEXT[st]}</text>
      </g>
    );
  };
  const bc = state('BC01');
  return (
    <div className="sld-wrap">
      <svg viewBox="0 0 720 300" className="sld" role="img" aria-label="6.6 kV HT single-line diagram" data-testid="ht-sld">
        {inc('INC01', 150, 'INC-01')}
        {inc('INC02', 570, 'INC-02')}
        <line x1={50} y1={130} x2={330} y2={130} className={`sld-bus ${live(bus.a)}`} data-testid="bus-A" data-energised={String(bus.a)} />
        <line x1={390} y1={130} x2={670} y2={130} className={`sld-bus ${live(bus.b)}`} data-testid="bus-B" data-energised={String(bus.b)} />
        <text x={56} y={122} className="sld-label">BUS A</text>
        <text x={630} y={122} className="sld-label">BUS B</text>
        <g data-testid="vcb-BC01" data-state={bc}>
          <line x1={330} y1={130} x2={344} y2={130} className={`sld-line ${live(bus.a)}`} />
          <rect x={344} y={116} width={32} height={28} rx={3} className={`sld-vcb sld-vcb-${bc}`} />
          <text x={360} y={134} textAnchor="middle" className="sld-vcb-text">BC</text>
          <line x1={376} y1={130} x2={390} y2={130} className={`sld-line ${live(bus.b)}`} />
          <text x={360} y={106} textAnchor="middle" className={`sld-state sld-state-${bc}`}>BC-01 {BREAKER_TEXT[bc]}</text>
        </g>
        {feeders.map((f) => {
          const run = b(V.run(f.n));
          const fault = b(V.fault(f.n));
          const energised = f.bus === 'a' ? bus.a : bus.b;
          const st = fault ? 'fault' : run ? 'running' : run === null ? 'unknown' : 'stopped';
          return (
            <g key={f.n} data-testid={`feeder-P0${f.n}`} data-state={st}>
              <line x1={f.x} y1={130} x2={f.x} y2={165} className={`sld-line ${live(energised)}`} />
              <rect x={f.x - 10} y={165} width={20} height={20} rx={2} className={`sld-vcb sld-vcb-${run ? 'closed' : 'open'}`} />
              <line x1={f.x} y1={185} x2={f.x} y2={218} className={`sld-line ${live(energised && run === true)}`} />
              <circle cx={f.x} cy={240} r={22} className={`sld-motor sld-motor-${st}`} />
              <text x={f.x} y={245} textAnchor="middle" className="sld-motor-text">M</text>
              <text x={f.x} y={280} textAnchor="middle" className="sld-label">P-0{f.n} {fmt(n(V.current(f.n)), 0, 'A')}</text>
              <text x={f.x} y={296} textAnchor="middle" className={`sld-state sld-state-${st === 'running' ? 'closed' : st === 'fault' ? 'tripped' : 'open'}`}>
                {st.toUpperCase()}
              </text>
            </g>
          );
        })}
      </svg>
      <div className="sld-legend small muted">
        <span className={`interlock-badge interlock-${ilk === null ? 'unknown' : ilk ? 'ok' : 'bad'}`} data-testid="interlock-badge">
          2-of-3 INTERLOCK {ilk === null ? '—' : ilk ? 'OK' : 'VIOLATED'}
        </span>
        <span><span className="sld-key sld-vcb-closed" /> closed</span>
        <span><span className="sld-key sld-vcb-open" /> open</span>
        <span><span className="sld-key sld-vcb-tripped" /> tripped</span>
        {BREAKERS.map((br) => {
          const tcs = b(V.breaker(br.id, 'TCHealthy'));
          const spring = b(V.breaker(br.id, 'SpringCharged'));
          return (
            <span key={br.id} data-testid={`vcb-health-${br.id}`} className={tcs === false ? 'text-bad' : undefined}>
              {br.label}: TCS {tcs === null ? '—' : tcs ? 'healthy' : 'UNHEALTHY'} · spring {spring === null ? '—' : spring ? 'charged' : 'discharged'}
            </span>
          );
        })}
      </div>
    </div>
  );
}

// ─── Power & APFC ────────────────────────────────────────────────────────────

function PowerCard({ n, b }: { n: Num; b: Bool }) {
  const mw = n(V.mw);
  const pf = n(V.pf);
  const pl = powerLevel(mw);
  const pfl = pfLevel(pf);
  const scale = POWER_CAP_MW * 1.25;
  const fill = mw === null ? 0 : Math.min(100, (mw / scale) * 100);
  const capAt = (POWER_CAP_MW / scale) * 100;
  const earth = b(V.apfcEarthFault);
  return (
    <section className="panel power-card" data-testid="power-card" data-level={pl}>
      <h2 className="panel-title">Power &amp; APFC</h2>
      <div className="power-big">
        <span className={`power-mw power-${pl}`} data-testid="power-mw">{fmt(mw, 3)}</span> <span className="muted">MW</span>
        <span className={`power-tag power-${pl}`}>{pl === 'over' ? 'ABOVE CAP' : pl === 'near' ? 'NEAR CAP' : pl === 'ok' ? 'WITHIN CAP' : '—'}</span>
      </div>
      <div className="cap-bar" role="meter" aria-label="Total active power against the 2.15 MW tender cap" aria-valuemin={0}
           aria-valuemax={scale} aria-valuenow={mw ?? undefined} data-testid="cap-bar">
        <div className={`cap-fill power-bg-${pl}`} style={{ width: `${fill}%` }} />
        <div className="cap-marker" style={{ left: `${capAt}%` }} title={`Tender cap ${POWER_CAP_MW} MW`} />
      </div>
      <div className="small muted">Tender cap {POWER_CAP_MW} MW · {mw === null ? '—' : `${((mw / POWER_CAP_MW) * 100).toFixed(0)} % of cap`}</div>
      <table className="kv-table power-kv">
        <tbody>
          <tr data-testid="pf-row" data-level={pfl}>
            <th>Power factor</th>
            <td className={`pf-${pfl}`}>{fmt(pf, 3)} lag</td>
            <td className="small muted">target {PF_TARGET} · alarm &lt; {PF_LOW_ALARM}</td>
          </tr>
          <tr><th>Line voltage</th><td>{fmt(n(V.kv), 2, 'kV')}</td><td className="small muted">nominal 6.6 kV</td></tr>
          <tr><th>Line current</th><td>{fmt(n(V.amps), 1, 'A')}</td><td /></tr>
          <tr><th>Frequency</th><td>{fmt(n(V.hz), 2, 'Hz')}</td><td /></tr>
          <tr><th>Energy</th><td>{fmt(n(V.mwh), 2, 'MWh')}</td><td /></tr>
          <tr><th>APFC stages ON</th><td data-testid="apfc-stages">{fmt(n(V.apfcStages), 0)}</td><td /></tr>
        </tbody>
      </table>
      <span className={`annun ${earth ? 'annun-on annun-critical' : 'annun-off'}`} data-testid="apfc-earth-fault" data-active={String(earth === true)}>
        APFC CAPACITOR EARTH FAULT
      </span>
    </section>
  );
}

// ─── PT100 matrix ────────────────────────────────────────────────────────────

function Pt100Matrix({ n, b }: { n: Num; b: Bool }) {
  return (
    <section className="panel">
      <div className="toolbar">
        <h2 className="panel-title">PT100 temperature scanner</h2>
        <span className="small muted">
          Winding HIGH ≥ {WINDING_HIGH_C} °C / TRIP ≥ {WINDING_TRIP_C} °C · Bearing &amp; thrust HIGH ≥ {BEARING_HIGH_C} °C / TRIP ≥ {BEARING_TRIP_C} °C
        </span>
      </div>
      <table className="data-table pt100" data-testid="pt100-matrix">
        <thead>
          <tr><th>Pump</th>{PT100_POINTS.map((p) => <th key={p.key}>{p.label}</th>)}<th>Thrust oil</th></tr>
        </thead>
        <tbody>
          {VIDC_PUMPS.map((pn) => {
            const oilLow = b(V.thrustOilLow(pn));
            return (
              <tr key={pn}>
                <td><b>P-0{pn}</b> <span className="small muted">{b(V.run(pn)) ? 'running' : 'stopped'}</span></td>
                {PT100_POINTS.map((p) => {
                  const v = n(V.temp(pn, p.key));
                  const lvl = tempLevel(v, p.kind);
                  return (
                    <td key={p.key} className={`temp temp-${lvl}`} data-level={lvl} data-testid={`pt100-P0${pn}-${p.key}`}>
                      {fmt(v, 1)}{lvl === 'high' ? ' ▲' : lvl === 'trip' ? ' ▲▲' : ''}
                    </td>
                  );
                })}
                <td className={oilLow ? 'temp temp-trip' : 'temp temp-normal'} data-testid={`pt100-P0${pn}-oil`}>
                  {oilLow === null ? '—' : oilLow ? 'LOW' : 'OK'}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

// ─── 110 V DCDB and 415 V LT ─────────────────────────────────────────────────

function Annun({ id, label, on, tone = 'high' }: { id: string; label: string; on: boolean | null; tone?: 'high' | 'critical' }) {
  return (
    <span className={`annun ${on ? `annun-on annun-${tone}` : on === null ? 'annun-unknown' : 'annun-off'}`} data-testid={`annun-${id}`}
          data-active={String(on === true)}>
      {label}
    </span>
  );
}

function DcdbPanel({ n, b }: { n: Num; b: Bool }) {
  const volts = n(V.dcVolts);
  const lvl = dcLevel(volts);
  return (
    <section className="panel" data-testid="dcdb-panel" data-level={lvl}>
      <h2 className="panel-title">110 V DCDB · battery &amp; chargers</h2>
      <div className="dc-readings">
        <div><div className="small muted">DC bus voltage</div><div className={`dc-big dc-${lvl}`} data-testid="dc-volts">{fmt(volts, 1, 'V')}</div>
          <div className="small muted">nominal 110 V · UV &lt; {DC_UNDER_V} V · OV &gt; {DC_OVER_V} V</div></div>
        <div><div className="small muted">DC load current</div><div className="dc-big">{fmt(n(V.dcAmps), 1, 'A')}</div></div>
        <div><div className="small muted">Earth leakage</div><div className="dc-big">{fmt(n(V.dcLeakage), 2, 'mA')}</div></div>
      </div>
      <div className="annun-grid">
        <Annun id="dc-uv" label="DC UNDER-VOLTAGE" on={volts === null ? null : lvl === 'under'} tone="critical" />
        <Annun id="dc-ov" label="DC OVER-VOLTAGE" on={volts === null ? null : lvl === 'over'} />
        <Annun id="charger1-ac" label="CHARGER-1 AC FAIL" on={b(V.charger1AcFail)} />
        <Annun id="charger2-ac" label="CHARGER-2 AC FAIL" on={b(V.charger2AcFail)} />
        <Annun id="charger-fail" label="CHARGER FAIL" on={b(V.chargerFail)} />
        <Annun id="dc-earth" label="DC EARTH FAULT" on={b(V.dcEarthFault)} />
        <Annun id="dc-fail" label="DC FAIL" on={b(V.dcFail)} tone="critical" />
      </div>
    </section>
  );
}

function LtPanel({ n, b }: { n: Num; b: Bool }) {
  const on = b(V.ltAcbOn);
  const trip = b(V.ltAcbTrip);
  return (
    <section className="panel" data-testid="lt-panel">
      <h2 className="panel-title">415 V LT auxiliary</h2>
      <div className="dc-readings">
        <div><div className="small muted">Aux ACB</div>
          <div className={`dc-big ${trip ? 'dc-under' : on ? 'dc-normal' : ''}`} data-testid="lt-acb">{trip ? 'TRIPPED' : on === null ? '—' : on ? 'ON' : 'OFF'}</div></div>
        <div><div className="small muted">LT voltage</div><div className="dc-big">{fmt(n(V.ltVolts), 0, 'V')}</div></div>
        <div><div className="small muted">LT current</div><div className="dc-big">{fmt(n(V.ltAmps), 0, 'A')}</div></div>
      </div>
    </section>
  );
}

// ─── Lube & cooling ──────────────────────────────────────────────────────────

function LubeItem({ id, label, children, tone }: { id: string; label: string; children: ReactNode; tone: 'ok' | 'warn' | 'bad' | 'idle' }) {
  return (
    <div className={`lube-item lube-${tone}`} data-testid={`lube-${id}`} data-tone={tone}>
      <div className="small muted">{label}</div>
      <div className="lube-value">{children}</div>
    </div>
  );
}

function boosterTone(run: boolean | null, trip: boolean | null): ['ok' | 'bad' | 'idle', string] {
  if (trip) return ['bad', 'TRIP'];
  if (run === null) return ['idle', '—'];
  return run ? ['ok', 'RUNNING'] : ['idle', 'STOPPED'];
}

function LubeStrip({ n, b }: { n: Num; b: Bool }) {
  const [dutyTone, dutyText] = boosterTone(b(V.dutyRun), b(V.dutyTrip));
  const [sbTone, sbText] = boosterTone(b(V.standbyRun), b(V.standbyTrip));
  const flow = b(V.lubeFlowOk);
  const dp = b(V.filterDp);
  const ohtLow = b(V.ohtLow);
  return (
    <section className="panel" data-testid="lube-strip">
      <h2 className="panel-title">Forced water lubrication &amp; cooling</h2>
      <div className="lube-row">
        <LubeItem id="duty" label="Duty booster" tone={dutyTone}>{dutyText}</LubeItem>
        <LubeItem id="standby" label="Standby booster" tone={sbTone}>{sbText}</LubeItem>
        <LubeItem id="flow" label="Lube flow" tone={flow === null ? 'idle' : flow ? 'ok' : 'bad'}>{flow === null ? '—' : flow ? 'FLOW OK' : 'NO FLOW'}</LubeItem>
        <LubeItem id="filter" label="Pressure filter DP" tone={dp ? 'warn' : dp === null ? 'idle' : 'ok'}>{dp === null ? '—' : dp ? 'HIGH DP' : 'NORMAL'}</LubeItem>
        <LubeItem id="oht" label="OHT level" tone={ohtLow ? 'bad' : ohtLow === null ? 'idle' : 'ok'}>
          {fmt(n(V.ohtLevel), 2, 'm')}{ohtLow ? ' · LOW' : ''}
        </LubeItem>
      </div>
    </section>
  );
}
