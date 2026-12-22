// SpaceIoT demo Pump House: PLC profile, tag plan and equipment model, plus the pure rules that turn
// live tags into equipment states. Screens bind tags by alias (API_CONTRACTS §3A).
import type { Diagnostics, LiveTag, Quality, Scaling } from './types';

export const DEMO_PROJECT_NAME = 'PH-01 Main Pumping Station';
export const DEMO_PROJECT_DESCRIPTION =
  'SpaceIoT demo Pump House: sump, 3 pumps, 2 motorized butterfly valves, discharge header. Read-only supervision.';

export const DEMO_DEVICE = {
  name: 'PH-01 PLC-1',
  tagPrefix: 'PH01',
  protocol: 'modbus_tcp',
  host: '192.168.10.10',
  port: 502,
  unitId: 1,
  di: { start: 0, count: 10 },
  do: { start: 0, count: 5 },
  ai: { start: 0, count: 6 },
  pollIntervalMs: 1000,
  enabled: true,
  description: 'Modbus TCP PLC (demo profile). Values come from a local SpaceIoT PLC gateway or the simulator.',
} as const;

const DIAG_4_20: Diagnostics = { kind: '4-20mA', wireBreakBelowMa: 3.6, overRangeAboveMa: 21.0 };
// Loop registers are µA counts (4000..20000 = 4..20 mA), as served by the SpaceIoT gateway / virtual PLC.
const ma = (euMin: number, euMax: number): Scaling => ({ rawMin: 4000, rawMax: 20000, euMin, euMax });

export interface DemoTagSpec {
  area: 'di' | 'do' | 'ai';
  address: number;
  alias: string;
  description: string;
  engineeringUnit?: string;
  scaling?: Scaling;
  diagnostics?: Diagnostics;
}

export const A = {
  sumpLevel: 'PH01.Sump.Level',
  pressure: 'PH01.Discharge.Pressure',
  flow: 'PH01.Header.Flow',
  p1Run: 'PH01.P01.Run', p1Fault: 'PH01.P01.Fault', p1Current: 'PH01.P01.MotorCurrent', p1Cmd: 'PH01.P01.StartCmd',
  p2Run: 'PH01.P02.Run', p2Fault: 'PH01.P02.Fault', p2Current: 'PH01.P02.MotorCurrent', p2Cmd: 'PH01.P02.StartCmd',
  p3Run: 'PH01.P03.Run', p3Fault: 'PH01.P03.Fault', p3Current: 'PH01.P03.MotorCurrent', p3Cmd: 'PH01.P03.StartCmd',
  v1Open: 'PH01.MBFV01.Open', v1Closed: 'PH01.MBFV01.Closed', v1Cmd: 'PH01.MBFV01.OpenCmd',
  v2Open: 'PH01.MBFV02.Open', v2Closed: 'PH01.MBFV02.Closed', v2Cmd: 'PH01.MBFV02.OpenCmd',
} as const;

/** Every DI / DO / AI address of DEMO_DEVICE gets a meaningful alias, unit, scaling and diagnostics. */
export const DEMO_TAGS: DemoTagSpec[] = [
  { area: 'di', address: 0, alias: A.p1Run, description: 'Pump P-01 run feedback' },
  { area: 'di', address: 1, alias: A.p1Fault, description: 'Pump P-01 fault / trip' },
  { area: 'di', address: 2, alias: A.p2Run, description: 'Pump P-02 run feedback' },
  { area: 'di', address: 3, alias: A.p2Fault, description: 'Pump P-02 fault / trip' },
  { area: 'di', address: 4, alias: A.p3Run, description: 'Pump P-03 run feedback' },
  { area: 'di', address: 5, alias: A.p3Fault, description: 'Pump P-03 fault / trip' },
  { area: 'di', address: 6, alias: A.v1Open, description: 'MBFV-01 open limit switch' },
  { area: 'di', address: 7, alias: A.v1Closed, description: 'MBFV-01 closed limit switch' },
  { area: 'di', address: 8, alias: A.v2Open, description: 'MBFV-02 open limit switch' },
  { area: 'di', address: 9, alias: A.v2Closed, description: 'MBFV-02 closed limit switch' },
  { area: 'do', address: 0, alias: A.p1Cmd, description: 'Pump P-01 start command (supervised, read-only)' },
  { area: 'do', address: 1, alias: A.p2Cmd, description: 'Pump P-02 start command (supervised, read-only)' },
  { area: 'do', address: 2, alias: A.p3Cmd, description: 'Pump P-03 start command (supervised, read-only)' },
  { area: 'do', address: 3, alias: A.v1Cmd, description: 'MBFV-01 open command (supervised, read-only)' },
  { area: 'do', address: 4, alias: A.v2Cmd, description: 'MBFV-02 open command (supervised, read-only)' },
  { area: 'ai', address: 0, alias: A.sumpLevel, description: 'Sump / wet well level (LT-101)', engineeringUnit: 'm', scaling: ma(0, 6), diagnostics: DIAG_4_20 },
  { area: 'ai', address: 1, alias: A.pressure, description: 'Discharge header pressure (PT-101)', engineeringUnit: 'bar', scaling: ma(0, 10), diagnostics: DIAG_4_20 },
  { area: 'ai', address: 2, alias: A.flow, description: 'Discharge header flow (FT-101)', engineeringUnit: 'm³/h', scaling: ma(0, 600), diagnostics: DIAG_4_20 },
  { area: 'ai', address: 3, alias: A.p1Current, description: 'Pump P-01 motor current', engineeringUnit: 'A', scaling: ma(0, 150), diagnostics: DIAG_4_20 },
  { area: 'ai', address: 4, alias: A.p2Current, description: 'Pump P-02 motor current', engineeringUnit: 'A', scaling: ma(0, 150), diagnostics: DIAG_4_20 },
  { area: 'ai', address: 5, alias: A.p3Current, description: 'Pump P-03 motor current', engineeringUnit: 'A', scaling: ma(0, 150), diagnostics: DIAG_4_20 },
];

// ─── Equipment model ─────────────────────────────────────────────────────────

export type EquipmentKind = 'pump' | 'valve' | 'sump' | 'instrument';

export interface EquipmentTagRef {
  role: string;
  label: string;
  alias: string;
}

export interface Equipment {
  id: string;
  kind: EquipmentKind;
  label: string;
  title: string;
  primaryAlias: string;
  tags: EquipmentTagRef[];
}

function pump(n: 1 | 2 | 3): Equipment {
  const k = `p${n}` as 'p1' | 'p2' | 'p3';
  return {
    id: `P-0${n}`, kind: 'pump', label: `P-0${n}`, title: `Pump P-0${n}`, primaryAlias: A[`${k}Run`],
    tags: [
      { role: 'run', label: 'Run feedback', alias: A[`${k}Run`] },
      { role: 'fault', label: 'Fault / trip', alias: A[`${k}Fault`] },
      { role: 'current', label: 'Motor current', alias: A[`${k}Current`] },
      { role: 'command', label: 'Start command (DO)', alias: A[`${k}Cmd`] },
    ],
  };
}

function valve(n: 1 | 2): Equipment {
  const k = `v${n}` as 'v1' | 'v2';
  return {
    id: `MBFV-0${n}`, kind: 'valve', label: `MBFV-0${n}`, title: `Motorized Butterfly Valve MBFV-0${n}`, primaryAlias: A[`${k}Open`],
    tags: [
      { role: 'open', label: 'Open limit', alias: A[`${k}Open`] },
      { role: 'closed', label: 'Closed limit', alias: A[`${k}Closed`] },
      { role: 'command', label: 'Open command (DO)', alias: A[`${k}Cmd`] },
    ],
  };
}

function instrument(id: string, title: string, alias: string): Equipment {
  return { id, kind: 'instrument', label: id, title, primaryAlias: alias, tags: [{ role: 'value', label: title, alias }] };
}

export const EQUIPMENT: Equipment[] = [
  { id: 'SUMP-01', kind: 'sump', label: 'SUMP', title: 'Sump / Wet Well', primaryAlias: A.sumpLevel,
    tags: [{ role: 'level', label: 'Sump level', alias: A.sumpLevel }] },
  pump(1), pump(2), pump(3),
  valve(1), valve(2),
  instrument('PT-101', 'Discharge Pressure', A.pressure),
  instrument('FT-101', 'Header Flow', A.flow),
  instrument('LT-101', 'Sump Level', A.sumpLevel),
  instrument('IT-01', 'P-01 Motor Current', A.p1Current),
  instrument('IT-02', 'P-02 Motor Current', A.p2Current),
  instrument('IT-03', 'P-03 Motor Current', A.p3Current),
];

export const equipmentById = (id: string): Equipment | undefined => EQUIPMENT.find((e) => e.id === id);

// ─── State rules (pure) ──────────────────────────────────────────────────────

export type PumpState = 'RUNNING' | 'STOPPED' | 'FAULT' | 'STALE';
export type ValveState = 'OPEN' | 'CLOSED' | 'TRAVEL' | 'FAULT' | 'STALE';

const isGoodTrue = (t?: LiveTag) => t?.quality === 'GOOD' && t.value === true;

export function pumpState(run?: LiveTag, fault?: LiveTag): PumpState {
  if (isGoodTrue(fault)) return 'FAULT';
  if (run?.quality === 'BAD' || fault?.quality === 'BAD') return 'FAULT';
  if (!run || run.quality !== 'GOOD' || run.value === null || fault?.quality === 'STALE') return 'STALE';
  return run.value === true ? 'RUNNING' : 'STOPPED';
}

export function valveState(open?: LiveTag, closed?: LiveTag): ValveState {
  if (open?.quality === 'BAD' || closed?.quality === 'BAD') return 'FAULT';
  if (!open || !closed || open.quality !== 'GOOD' || closed.quality !== 'GOOD') return 'STALE';
  if (open.value === true && closed.value === true) return 'FAULT'; // limit-switch discrepancy
  if (open.value === true) return 'OPEN';
  if (closed.value === true) return 'CLOSED';
  return 'TRAVEL';
}

export const SUMP_LOW_PCT = 20;
export const SUMP_HIGH_PCT = 80;

export interface SumpReading {
  level: number | null;
  pct: number | null;
  quality: Quality | 'NO_DATA';
  low: boolean;
  high: boolean;
}

export function sumpReading(tag: LiveTag | undefined, scaling?: Scaling | null): SumpReading {
  if (!tag) return { level: null, pct: null, quality: 'NO_DATA', low: false, high: false };
  const euMin = scaling?.euMin ?? 0;
  const euMax = scaling?.euMax ?? 6;
  const level = typeof tag.value === 'number' ? tag.value : null;
  const pct = level === null ? null : Math.max(0, Math.min(100, ((level - euMin) / (euMax - euMin)) * 100));
  const good = tag.quality === 'GOOD' && pct !== null;
  return { level, pct, quality: tag.quality, low: good && pct! <= SUMP_LOW_PCT, high: good && pct! >= SUMP_HIGH_PCT };
}

/** Human-readable wire-break / diagnostic status of an AI tag. */
export function wireBreakStatus(tag: LiveTag | undefined, diagnostics?: Diagnostics | null): { label: string; tone: 'good' | 'uncertain' | 'bad' | 'stale' | 'muted' } {
  if (!diagnostics || diagnostics.kind !== '4-20mA') return { label: 'No loop diagnostics', tone: 'muted' };
  if (!tag) return { label: 'No data', tone: 'stale' };
  if (tag.qualityReason === 'wire_break') return { label: `WIRE BREAK (< ${diagnostics.wireBreakBelowMa} mA)`, tone: 'bad' };
  if (tag.qualityReason === 'out_of_range') return { label: `OUT OF RANGE (> ${diagnostics.overRangeAboveMa} mA)`, tone: 'bad' };
  if (tag.quality === 'UNCERTAIN' && tag.qualityReason === 'under_range') return { label: `UNDER RANGE (${diagnostics.wireBreakBelowMa}–4 mA, clamped)`, tone: 'uncertain' };
  if (tag.quality === 'UNCERTAIN' && tag.qualityReason === 'over_range') return { label: `OVER RANGE (20–${diagnostics.overRangeAboveMa} mA, clamped)`, tone: 'uncertain' };
  if (tag.quality === 'UNCERTAIN') return { label: `UNCERTAIN (${tag.qualityReason ?? 'range'})`, tone: 'uncertain' };
  if (tag.quality === 'BAD') return { label: `BAD (${tag.qualityReason ?? 'error'})`, tone: 'bad' };
  if (tag.quality === 'STALE') return { label: `STALE (${tag.qualityReason ?? 'stale'})`, tone: 'stale' };
  return { label: 'Loop OK (4–20 mA)', tone: 'good' };
}

/** mA equivalent of a 4–20 mA raw value, linear over the tag's raw span (4000..20000 counts for the demo). */
export function loopCurrentMa(tag: LiveTag | undefined, scaling?: Scaling | null): number | null {
  if (!tag || typeof tag.raw !== 'number' || !scaling) return null;
  const frac = (tag.raw - scaling.rawMin) / (scaling.rawMax - scaling.rawMin);
  return 4 + frac * 16;
}
