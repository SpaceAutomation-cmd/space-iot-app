// Phase 3A: VIDC Lift Irrigation Pump House: Electrical & Health view (HT SLD, 2.15 MW cap, PT100 matrix,
// 110 V DCDB annunciators, lube strip), VIDC trend presets, ReportsView pump labels and the
// "Create VIDC Pump House" action.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { TrendsView } from '../src/components/TrendsView';
import { VidcElectricalView } from '../src/components/VidcElectricalView';
import { EngineApi } from '../src/lib/api';
import { fromSnapshot, emptyLiveState } from '../src/lib/liveStore';
import { clearToken, setToken } from '../src/lib/session';
import { presetsFor } from '../src/lib/trends';
import type { LiveTag, PlcTag } from '../src/lib/types';
import {
  BREAKERS, PT100_POINTS, V, VIDC_PUMPS, VIDC_TEMPLATE, breakerState, busEnergised, dcLevel, interlockOk, isVidcRegistry, pfLevel,
  powerLevel, pumpLabel, tempLevel,
} from '../src/lib/vidc';
import { FakeSocket, NOW, registryOf } from './fixtures';

const DEV = 'b1b2b3b4b5b6b1b2b3b4b5b6';
const VIDC_PROJECT = 'c0c0c0c0c0c0c0c0c0c0c0c0';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); clearToken(); });

// ─── A VIDC registry and live state ──────────────────────────────────────────

const NUMERIC = [
  V.sumpLevel, V.pressure, V.flow, V.kv, V.amps, V.mw, V.mwh, V.pf, V.hz, V.apfcStages, V.ltVolts, V.ltAmps, V.ohtLevel,
  V.dcVolts, V.dcAmps, V.dcLeakage,
  ...VIDC_PUMPS.map((n) => V.current(n)),
  ...VIDC_PUMPS.flatMap((n) => PT100_POINTS.map((p) => V.temp(n, p.key))),
];
const BOOLS = [
  ...VIDC_PUMPS.flatMap((n) => [V.run(n), V.fault(n), V.remote(n), V.mbfvOpen(n), V.mbfvClosed(n), V.mbfvTorque(n), V.thrustOilLow(n)]),
  ...BREAKERS.flatMap((b) => (['Closed', 'AutoTrip', 'SpringCharged', 'TCHealthy'] as const).map((s) => V.breaker(b.id, s))),
  V.interlock, V.apfcEarthFault, V.ltAcbOn, V.ltAcbTrip, V.dutyRun, V.dutyTrip, V.standbyRun, V.standbyTrip, V.lubeFlowOk, V.filterDp,
  V.ohtLow, V.charger1AcFail, V.charger2AcFail, V.chargerFail, V.dcEarthFault, V.dcFail,
];
const tagIdOf = (alias: string) => {
  const i = NUMERIC.indexOf(alias);
  return i >= 0 ? `modbus:${DEV}:ai:${i}` : `modbus:${DEV}:di:${BOOLS.indexOf(alias)}`;
};

function vidcRegistry(): Record<string, PlcTag> {
  const out: Record<string, PlcTag> = {};
  for (const alias of [...NUMERIC, ...BOOLS]) {
    const isNum = NUMERIC.includes(alias);
    const [, , area, address] = tagIdOf(alias).split(':');
    out[alias] = {
      tagId: tagIdOf(alias), alias, deviceId: DEV, area: area as PlcTag['area'], address: Number(address),
      dataType: isNum ? 'number' : 'bool', access: 'read', description: alias, engineeringUnit: null,
    };
  }
  return out;
}

/** A healthy plant: P-01..P-03 running, INC-01 + BC-01 closed, INC-02 open (2-of-3 respected). */
const HEALTHY: Record<string, number | boolean> = {
  [V.mw]: 1.85, [V.pf]: 0.982, [V.kv]: 6.61, [V.amps]: 165, [V.hz]: 50.01, [V.mwh]: 1234.5, [V.apfcStages]: 9,
  [V.sumpLevel]: 5.2, [V.pressure]: 4.8, [V.flow]: 1800, [V.ltVolts]: 415, [V.ltAmps]: 120, [V.ohtLevel]: 3.6,
  [V.dcVolts]: 111.2, [V.dcAmps]: 12.5, [V.dcLeakage]: 0.4,
  ...Object.fromEntries(VIDC_PUMPS.map((n) => [V.current(n), n < 4 ? 58 : 0])),
  ...Object.fromEntries(VIDC_PUMPS.flatMap((n) => PT100_POINTS.map((p) => [V.temp(n, p.key), p.kind === 'winding' ? 82 : 55]))),
  ...Object.fromEntries(BOOLS.map((a) => [a, false])),
  ...Object.fromEntries(VIDC_PUMPS.map((n) => [V.run(n), n < 4])),
  ...Object.fromEntries(VIDC_PUMPS.map((n) => [V.remote(n), true])),
  [V.breaker('INC01', 'Closed')]: true, [V.breaker('BC01', 'Closed')]: true, [V.breaker('INC02', 'Closed')]: false,
  ...Object.fromEntries(BREAKERS.flatMap((b) => [[V.breaker(b.id, 'SpringCharged'), true], [V.breaker(b.id, 'TCHealthy'), true]])),
  [V.interlock]: true, [V.ltAcbOn]: true, [V.dutyRun]: true, [V.lubeFlowOk]: true,
};

function liveOf(patch: Record<string, number | boolean> = {}, quality: Record<string, LiveTag['quality']> = {}) {
  const values = { ...HEALTHY, ...patch };
  const tags: LiveTag[] = Object.entries(values).map(([alias, value]) => {
    const [, , area, address] = tagIdOf(alias).split(':');
    return {
      tagId: tagIdOf(alias), alias, deviceId: DEV, area: area as LiveTag['area'], address: Number(address),
      dataType: typeof value === 'number' ? 'number' : 'bool', value, raw: value, engineeringUnit: null,
      quality: quality[alias] ?? 'GOOD', qualityReason: null, sourceTime: NOW, receivedAt: NOW, simulation: true,
    };
  });
  return fromSnapshot(emptyLiveState, { tags, serverTime: NOW, staleAfterSeconds: 90, simulator: { running: true } });
}

const REG = vidcRegistry();
const view = (patch: Record<string, number | boolean> = {}, quality: Record<string, LiveTag['quality']> = {}) =>
  render(<VidcElectricalView live={liveOf(patch, quality)} registry={REG} />);
const attr = (id: string, name: string) => screen.getByTestId(id).getAttribute(name);

// ─── Pure rules ──────────────────────────────────────────────────────────────

describe('VIDC state rules', () => {
  it('classifies power against the 2.15 MW cap, PF against 0.98 and DC against 100 / 125 V', () => {
    expect(powerLevel(1.9)).toBe('ok');
    expect(powerLevel(2.05)).toBe('near'); // ≥ 95 % of 2.15 = 2.0425
    expect(powerLevel(2.15)).toBe('near');
    expect(powerLevel(2.16)).toBe('over');
    expect(powerLevel(null)).toBe('unknown');
    expect(pfLevel(0.985)).toBe('ok');
    expect(pfLevel(0.96)).toBe('below-target');
    expect(pfLevel(0.93)).toBe('low');
    expect(dcLevel(111)).toBe('normal');
    expect(dcLevel(96)).toBe('under');
    expect(dcLevel(128)).toBe('over');
  });

  it('applies winding 110 / 130 °C and bearing 75 / 90 °C thresholds', () => {
    expect(tempLevel(109.9, 'winding')).toBe('normal');
    expect(tempLevel(110, 'winding')).toBe('high');
    expect(tempLevel(130, 'winding')).toBe('trip');
    expect(tempLevel(80, 'bearing')).toBe('high');
    expect(tempLevel(91, 'bearing')).toBe('trip');
    expect(tempLevel(null, 'bearing')).toBe('unknown');
  });

  it('derives breaker state, bus energisation and the 2-of-3 interlock', () => {
    expect(breakerState(true, false)).toBe('closed');
    expect(breakerState(false, true)).toBe('tripped');
    expect(breakerState(null, false)).toBe('unknown');
    expect(busEnergised(true, true, false)).toEqual({ a: true, b: true });
    expect(busEnergised(true, false, false)).toEqual({ a: true, b: false });
    expect(busEnergised(false, false, true)).toEqual({ a: false, b: true });
    expect(interlockOk(null, [true, true, false])).toBe(true);
    expect(interlockOk(null, [true, true, true])).toBe(false);
    expect(interlockOk(false, [true, false, false])).toBe(false); // PLC flag wins
    expect(interlockOk(null, [true, null, false])).toBeNull();
  });

  it('labels pumps P-01..P-04 for VIDC and PH-01 run aliases', () => {
    expect(pumpLabel('VIDC.P01.Run')).toBe('P-01');
    expect(pumpLabel('VIDC.P04.Run')).toBe('P-04');
    expect(pumpLabel('PH01.P02.Running')).toBe('P-02');
    expect(pumpLabel('VIDC.Lube.DutyBooster.Run')).toBeNull();
  });

  it('recognises VIDC registries only', () => {
    expect(isVidcRegistry(REG)).toBe(true);
    expect(isVidcRegistry(registryOf())).toBe(false);
  });
});

// ─── Electrical & Health view ────────────────────────────────────────────────

describe('VidcElectricalView', () => {
  it('shows an explanatory empty state for the PH-01 demo project', () => {
    render(<VidcElectricalView live={emptyLiveState} registry={registryOf()} />);
    expect(screen.getByTestId('vidc-empty').textContent).toContain('Create VIDC Pump House');
    expect(screen.queryByTestId('ht-sld')).toBeNull();
  });

  it('draws the HT SLD with breaker states, energised bus sections, feeders and the 2-of-3 interlock badge', () => {
    view();
    expect(screen.getByTestId('ht-sld')).toBeTruthy();
    expect(attr('vcb-INC01', 'data-state')).toBe('closed');
    expect(attr('vcb-BC01', 'data-state')).toBe('closed');
    expect(attr('vcb-INC02', 'data-state')).toBe('open');
    expect(attr('bus-A', 'data-energised')).toBe('true');
    expect(attr('bus-B', 'data-energised')).toBe('true'); // fed through the closed bus coupler
    expect(attr('feeder-P01', 'data-state')).toBe('running');
    expect(attr('feeder-P03', 'data-state')).toBe('running');
    expect(attr('feeder-P04', 'data-state')).toBe('stopped');
    expect(screen.getByTestId('interlock-badge').textContent).toContain('2-of-3 INTERLOCK OK');
    expect(screen.getByTestId('vcb-health-INC01').textContent).toContain('TCS healthy');
  });

  it('shows a tripped incomer, a dead bus section, a faulted feeder and an interlock violation', () => {
    view({
      [V.breaker('INC01', 'Closed')]: false, [V.breaker('INC01', 'AutoTrip')]: true, [V.breaker('BC01', 'Closed')]: false,
      [V.fault(2)]: true, [V.breaker('INC02', 'TCHealthy')]: false, [V.interlock]: false,
    });
    expect(attr('vcb-INC01', 'data-state')).toBe('tripped');
    expect(attr('vcb-BC01', 'data-state')).toBe('open');
    expect(attr('bus-A', 'data-energised')).toBe('false');
    expect(attr('bus-B', 'data-energised')).toBe('false');
    expect(attr('feeder-P02', 'data-state')).toBe('fault');
    expect(screen.getByTestId('interlock-badge').textContent).toContain('VIOLATED');
    expect(screen.getByTestId('vcb-health-INC02').textContent).toContain('UNHEALTHY');
  });

  it('shows BAD-quality breakers as unknown rather than open', () => {
    view({}, { [V.breaker('BC01', 'Closed')]: 'BAD' });
    expect(attr('vcb-BC01', 'data-state')).toBe('unknown');
  });

  it('plots total MW against the 2.15 MW cap and flags near / over cap', () => {
    const { unmount } = view();
    expect(screen.getByTestId('power-mw').textContent).toBe('1.850');
    expect(attr('power-card', 'data-level')).toBe('ok');
    const bar = screen.getByTestId('cap-bar');
    expect(bar.getAttribute('role')).toBe('meter');
    expect(bar.getAttribute('aria-label')).toContain('2.15 MW');
    expect(bar.getAttribute('aria-valuenow')).toBe('1.85');
    expect(screen.getByTestId('power-card').textContent).toContain('WITHIN CAP');
    unmount();
    const r2 = view({ [V.mw]: 2.08 });
    expect(attr('power-card', 'data-level')).toBe('near');
    expect(screen.getByTestId('power-card').textContent).toContain('NEAR CAP');
    r2.unmount();
    view({ [V.mw]: 2.24, [V.pf]: 0.93, [V.apfcEarthFault]: true });
    expect(attr('power-card', 'data-level')).toBe('over');
    expect(screen.getByTestId('power-card').textContent).toContain('ABOVE CAP');
    expect(attr('pf-row', 'data-level')).toBe('low');
    expect(attr('apfc-earth-fault', 'data-active')).toBe('true');
  });

  it('shows PF, kV, Hz, MWh and APFC stages', () => {
    view();
    expect(attr('pf-row', 'data-level')).toBe('ok');
    expect(screen.getByTestId('pf-row').textContent).toContain('0.982');
    const card = screen.getByTestId('power-card').textContent!;
    expect(card).toContain('6.61 kV');
    expect(card).toContain('50.01 Hz');
    expect(card).toContain('1234.50 MWh');
    expect(screen.getByTestId('apfc-stages').textContent).toBe('9');
    expect(attr('apfc-earth-fault', 'data-active')).toBe('false');
  });

  it('highlights PT100 points amber at HIGH and red at TRIP', () => {
    view({ [V.temp(1, 'WindingR')]: 115, [V.temp(2, 'WindingB')]: 131, [V.temp(3, 'BearingDE')]: 78, [V.temp(4, 'ThrustBearing')]: 92, [V.thrustOilLow(4)]: true });
    const matrix = screen.getByTestId('pt100-matrix');
    expect(within(matrix).getAllByRole('row')).toHaveLength(5); // header + P-01..P-04
    expect(attr('pt100-P01-WindingR', 'data-level')).toBe('high');
    expect(screen.getByTestId('pt100-P01-WindingR').className).toContain('temp-high');
    expect(attr('pt100-P02-WindingB', 'data-level')).toBe('trip');
    expect(screen.getByTestId('pt100-P02-WindingB').className).toContain('temp-trip');
    expect(attr('pt100-P03-BearingDE', 'data-level')).toBe('high');
    expect(attr('pt100-P04-ThrustBearing', 'data-level')).toBe('trip');
    expect(attr('pt100-P01-WindingY', 'data-level')).toBe('normal');
    expect(screen.getByTestId('pt100-P04-oil').textContent).toBe('LOW');
    expect(screen.getByTestId('pt100-P01-oil').textContent).toBe('OK');
  });

  it('lights the 110 V DCDB annunciators', () => {
    const { unmount } = view();
    expect(attr('dcdb-panel', 'data-level')).toBe('normal');
    expect(screen.getByTestId('dc-volts').textContent).toBe('111.2 V');
    for (const id of ['dc-uv', 'dc-ov', 'charger1-ac', 'charger2-ac', 'charger-fail', 'dc-earth', 'dc-fail']) {
      expect(attr(`annun-${id}`, 'data-active')).toBe('false');
    }
    unmount();
    view({ [V.dcVolts]: 96.4, [V.charger1AcFail]: true, [V.chargerFail]: true, [V.dcEarthFault]: true });
    expect(attr('dcdb-panel', 'data-level')).toBe('under');
    expect(attr('annun-dc-uv', 'data-active')).toBe('true');
    expect(screen.getByTestId('annun-dc-uv').className).toContain('annun-critical');
    expect(attr('annun-dc-ov', 'data-active')).toBe('false');
    expect(attr('annun-charger1-ac', 'data-active')).toBe('true');
    expect(attr('annun-charger2-ac', 'data-active')).toBe('false');
    expect(attr('annun-charger-fail', 'data-active')).toBe('true');
    expect(attr('annun-dc-earth', 'data-active')).toBe('true');
  });

  it('shows the LT ACB and the lube & cooling strip', () => {
    const { unmount } = view();
    expect(screen.getByTestId('lt-acb').textContent).toBe('ON');
    expect(attr('lube-duty', 'data-tone')).toBe('ok');
    expect(attr('lube-standby', 'data-tone')).toBe('idle');
    expect(attr('lube-flow', 'data-tone')).toBe('ok');
    expect(attr('lube-filter', 'data-tone')).toBe('ok');
    expect(attr('lube-oht', 'data-tone')).toBe('ok');
    unmount();
    view({ [V.dutyRun]: false, [V.dutyTrip]: true, [V.standbyRun]: true, [V.lubeFlowOk]: false, [V.filterDp]: true, [V.ohtLow]: true, [V.ltAcbTrip]: true });
    expect(screen.getByTestId('lt-acb').textContent).toBe('TRIPPED');
    expect(attr('lube-duty', 'data-tone')).toBe('bad');
    expect(screen.getByTestId('lube-duty').textContent).toContain('TRIP');
    expect(attr('lube-standby', 'data-tone')).toBe('ok');
    expect(attr('lube-flow', 'data-tone')).toBe('bad');
    expect(screen.getByTestId('lube-flow').textContent).toContain('NO FLOW');
    expect(attr('lube-filter', 'data-tone')).toBe('warn');
    expect(attr('lube-oht', 'data-tone')).toBe('bad');
  });
});

// ─── Trend presets ───────────────────────────────────────────────────────────

describe('VIDC trend presets', () => {
  it('offers the four VIDC presets for a VIDC registry and the PH-01 presets otherwise', () => {
    expect(presetsFor(REG).map((p) => p.label)).toEqual([
      'Total MW & Power Factor', 'Motor PT100 Temperatures', 'Sump Level, Pressure & Flow', '110 V DC Bus',
    ]);
    expect(presetsFor(registryOf()).map((p) => p.key).some((k) => k.startsWith('vidc'))).toBe(false);
  });

  it('defaults TrendsView to Total MW & PF and switches to the PT100 preset', async () => {
    const urls: URL[] = [];
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
      const u = new URL(String(url));
      urls.push(u);
      const from = u.searchParams.get('from')!;
      const to = u.searchParams.get('to')!;
      return new Response(JSON.stringify({
        projectId: VIDC_PROJECT, from, to, bucketSeconds: 60, autoBucket: true, targetBuckets: 300,
        series: (u.searchParams.get('tagIds') ?? '').split(',').map((id) => ({
          tagId: id, name: id, description: null, unit: null, dataType: 'number', euMin: null, euMax: null, truncated: false,
          buckets: [{ ts: from, min: 1, max: 2, avg: 1.5, last: 1.5, count: 2, goodCount: 2, uncertainCount: 0, badCount: 0 }],
          summary: { min: 1, max: 2, avg: 1.5, last: 1.5, samples: 2, goodSamples: 2, uncertainSamples: 0, badSamples: 0 },
        })),
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const api = new EngineApi(() => 'tok', 'http://127.0.0.1:8001', fetchImpl as unknown as typeof fetch);
    render(<TrendsView api={api} projectId={VIDC_PROJECT} registry={REG} now={() => Date.parse(NOW)} />);
    await waitFor(() => expect(urls.length).toBeGreaterThan(0));
    expect(urls[0].searchParams.get('tagIds')).toBe([tagIdOf(V.mw), tagIdOf(V.pf)].join(','));
    for (const key of ['vidc-power', 'vidc-pt100', 'vidc-process', 'vidc-dc']) expect(screen.getByTestId(`preset-${key}`)).toBeTruthy();
    fireEvent.click(screen.getByTestId('preset-vidc-pt100'));
    await waitFor(() => expect(urls.at(-1)!.searchParams.get('tagIds')).toBe(VIDC_PUMPS.map((n) => tagIdOf(V.temp(n, 'WindingR'))).join(',')));
    fireEvent.click(screen.getByTestId('preset-vidc-dc'));
    await waitFor(() => expect(urls.at(-1)!.searchParams.get('tagIds')).toBe([tagIdOf(V.dcVolts), tagIdOf(V.dcAmps)].join(',')));
  });
});

// ─── Create VIDC Pump House ──────────────────────────────────────────────────

const exp = Math.floor(Date.now() / 1000) + 900;
const TOKEN = `h.${btoa(JSON.stringify({ _id: 'u1', type: 'access', exp })).replace(/=+$/, '')}.s`;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('Create VIDC Pump House', () => {
  beforeEach(() => {
    FakeSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeSocket);
  });

  it('posts /projects/vidc-demo, selects the project and opens the Electrical & Health tab', async () => {
    let created = false;
    const calls: { method: string; path: string }[] = [];
    const vidcProject = { id: VIDC_PROJECT, name: 'VIDC Lift Irrigation Pump House', description: null, schemaVersion: 1, createdAt: 'x', updatedAt: 'x', template: VIDC_TEMPLATE };
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      const method = init?.method ?? 'GET';
      calls.push({ method, path });
      if (path.endsWith('/health')) return json({ status: 'ok', dependencies: { mongodb: { status: 'ok' } } });
      if (path.endsWith('/me')) return json({ id: 'u1', name: 'Operator', role: 'admin', canAccessScada: true });
      if (path.endsWith('/projects/vidc-demo') && method === 'POST') {
        created = true;
        return json({
          project: vidcProject, created: true, template: VIDC_TEMPLATE,
          devices: ['VIDC-PLC-1', 'VIDC-HT-LT', 'VIDC-TEMP', 'VIDC-DCDB'].map((name, i) => ({ id: `d${i}`, name, tagCount: 1, templateDevice: name })),
          tags: { created: 105, existing: 0, skipped: 0, templateTags: 105 },
          alarmRules: { template: VIDC_TEMPLATE, created: Array.from({ length: 104 }, (_, i) => `r${i}`), existing: [], skipped: [] },
        }, 201);
      }
      if (path.endsWith('/projects')) return json(created ? [vidcProject] : []);
      if (path.endsWith('/plc-tags')) return json(Object.values(REG));
      if (path.endsWith('/live')) return json({ projectId: VIDC_PROJECT, serverTime: NOW, staleAfterSeconds: 90, simulator: { running: false }, tags: [], byAlias: {} });
      return json([]);
    }));
    setToken(TOKEN);
    render(<App />);
    const button = await screen.findByTestId('create-vidc');
    expect(button.textContent).toContain('Create VIDC Pump House');
    await act(async () => { fireEvent.click(button); });
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/v1/scada/projects/vidc-demo')).toBe(true));
    await waitFor(() => expect(screen.getByTestId('vidc-electrical')).toBeTruthy());
    expect(screen.getByTestId('view-electrical').className).toContain('active');
    expect(screen.getByTestId('ht-sld')).toBeTruthy();
    expect(document.body.textContent).toContain('4 PLCs, 105 tags created, 104 alarm rules created');
  });
});
