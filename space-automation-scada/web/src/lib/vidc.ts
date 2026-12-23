// Phase 3A: VIDC Lift Irrigation Pump House (engine template "vidc-pump-house-v1"): tag aliases, tender
// limits, trend presets and the pure state rules behind the Electrical & Health view.
// Aliases and limits mirror engine/scada_engine/vidc_plant.py; tests/phase3aVidc.test.tsx covers them.
import type { LiveTag, PlcTag } from './types';

export const VIDC_TEMPLATE = 'vidc-pump-house-v1';
export const VIDC_PROJECT_NAME = 'VIDC Lift Irrigation Pump House';
export const VIDC_PUMPS = [1, 2, 3, 4] as const;
export const POWER_CAP_MW = 2.15;
export const PF_TARGET = 0.98;
export const PF_LOW_ALARM = 0.95;
export const WINDING_HIGH_C = 110;
export const WINDING_TRIP_C = 130;
export const BEARING_HIGH_C = 75;
export const BEARING_TRIP_C = 90;
export const DC_NOMINAL_V = 110;
export const DC_UNDER_V = 100;
export const DC_OVER_V = 125;

export type BreakerId = 'INC01' | 'BC01' | 'INC02';
export const BREAKERS: { id: BreakerId; label: string }[] = [
  { id: 'INC01', label: 'INC-01 VCB' }, { id: 'BC01', label: 'Bus Coupler BC-01' }, { id: 'INC02', label: 'INC-02 VCB' },
];

export const PT100_POINTS = [
  { key: 'WindingR', label: 'Winding R', kind: 'winding' },
  { key: 'WindingY', label: 'Winding Y', kind: 'winding' },
  { key: 'WindingB', label: 'Winding B', kind: 'winding' },
  { key: 'BearingDE', label: 'Motor DE', kind: 'bearing' },
  { key: 'BearingNDE', label: 'Motor NDE', kind: 'bearing' },
  { key: 'ThrustBearing', label: 'Pump Thrust', kind: 'bearing' },
] as const;
export type Pt100Kind = (typeof PT100_POINTS)[number]['kind'];

const pump = (n: number) => `VIDC.P0${n}`;
export const V = {
  sumpLevel: 'VIDC.Sump.Level', pressure: 'VIDC.Header.Pressure', flow: 'VIDC.Header.Flow',
  run: (n: number) => `${pump(n)}.Run`, fault: (n: number) => `${pump(n)}.Fault`, remote: (n: number) => `${pump(n)}.Remote`,
  current: (n: number) => `${pump(n)}.MotorCurrent`,
  mbfvOpen: (n: number) => `${pump(n)}.MBFV.Open`, mbfvClosed: (n: number) => `${pump(n)}.MBFV.Closed`,
  mbfvTorque: (n: number) => `${pump(n)}.MBFV.TorqueTrip`,
  temp: (n: number, point: string) => `VIDC.Temp.P0${n}.${point}`,
  thrustOilLow: (n: number) => `VIDC.Temp.P0${n}.ThrustOilLow`,
  breaker: (id: BreakerId, signal: 'Closed' | 'AutoTrip' | 'SpringCharged' | 'TCHealthy') => `VIDC.HT.${id}.${signal}`,
  interlock: 'VIDC.HT.Interlock.OK',
  kv: 'VIDC.HT.Voltage', amps: 'VIDC.HT.Current', mw: 'VIDC.HT.ActivePower', mwh: 'VIDC.HT.Energy',
  pf: 'VIDC.HT.PowerFactor', hz: 'VIDC.HT.Frequency',
  apfcStages: 'VIDC.APFC.StagesOn', apfcEarthFault: 'VIDC.APFC.CapEarthFault',
  ltAcbOn: 'VIDC.LT.ACB.On', ltAcbTrip: 'VIDC.LT.ACB.Trip', ltVolts: 'VIDC.LT.Voltage', ltAmps: 'VIDC.LT.Current',
  dutyRun: 'VIDC.Lube.DutyBooster.Run', dutyTrip: 'VIDC.Lube.DutyBooster.Trip',
  standbyRun: 'VIDC.Lube.StandbyBooster.Run', standbyTrip: 'VIDC.Lube.StandbyBooster.Trip',
  lubeFlowOk: 'VIDC.Lube.FlowOK', filterDp: 'VIDC.Lube.FilterHighDP', ohtLevel: 'VIDC.Lube.OHT.Level', ohtLow: 'VIDC.Lube.OHT.LevelLow',
  dcVolts: 'VIDC.DCDB.BusVoltage', dcAmps: 'VIDC.DCDB.LoadCurrent', dcLeakage: 'VIDC.DCDB.EarthLeakage',
  charger1AcFail: 'VIDC.DCDB.Charger1.ACFail', charger2AcFail: 'VIDC.DCDB.Charger2.ACFail',
  chargerFail: 'VIDC.DCDB.ChargerFail', dcEarthFault: 'VIDC.DCDB.EarthFault', dcFail: 'VIDC.DCDB.DCFail',
};

/** A project is shown as VIDC when its registry has the VIDC electrical, thermal or DCDB tags. */
export function isVidcRegistry(registry: Record<string, PlcTag>): boolean {
  return [V.mw, V.temp(1, 'WindingR'), V.dcVolts].some((a) => a in registry);
}

export const VIDC_TREND_PRESETS: { key: string; label: string; aliases: string[] }[] = [
  { key: 'vidc-power', label: 'Total MW & Power Factor', aliases: [V.mw, V.pf] },
  { key: 'vidc-pt100', label: 'Motor PT100 Temperatures', aliases: VIDC_PUMPS.map((n) => V.temp(n, 'WindingR')) },
  { key: 'vidc-process', label: 'Sump Level, Pressure & Flow', aliases: [V.sumpLevel, V.pressure, V.flow] },
  { key: 'vidc-dc', label: '110 V DC Bus', aliases: [V.dcVolts, V.dcAmps] },
];

/** A live value usable for display: GOOD or UNCERTAIN (clamped) only; BAD / STALE / missing give null. */
export function usable(tag: LiveTag | undefined): boolean | number | null {
  if (!tag || (tag.quality !== 'GOOD' && tag.quality !== 'UNCERTAIN')) return null;
  return tag.value;
}

export function num(tag: LiveTag | undefined): number | null {
  const v = usable(tag);
  return typeof v === 'number' ? v : null;
}

export function bool(tag: LiveTag | undefined): boolean | null {
  const v = usable(tag);
  return typeof v === 'boolean' ? v : null;
}

export type TempLevel = 'normal' | 'high' | 'trip' | 'unknown';
export function tempLevel(value: number | null, kind: Pt100Kind): TempLevel {
  if (value === null) return 'unknown';
  const [high, trip] = kind === 'winding' ? [WINDING_HIGH_C, WINDING_TRIP_C] : [BEARING_HIGH_C, BEARING_TRIP_C];
  return value >= trip ? 'trip' : value >= high ? 'high' : 'normal';
}

export type PowerLevel = 'ok' | 'near' | 'over' | 'unknown';
/** Against the 2.15 MW tender cap: 'near' from 95 % of the cap, 'over' above it. */
export function powerLevel(mw: number | null): PowerLevel {
  if (mw === null) return 'unknown';
  return mw > POWER_CAP_MW ? 'over' : mw >= POWER_CAP_MW * 0.95 ? 'near' : 'ok';
}

export type PfLevel = 'ok' | 'below-target' | 'low' | 'unknown';
export function pfLevel(pf: number | null): PfLevel {
  if (pf === null) return 'unknown';
  return pf < PF_LOW_ALARM ? 'low' : pf < PF_TARGET - 0.005 ? 'below-target' : 'ok';
}

export type DcLevel = 'normal' | 'under' | 'over' | 'unknown';
export function dcLevel(volts: number | null): DcLevel {
  if (volts === null) return 'unknown';
  return volts < DC_UNDER_V ? 'under' : volts > DC_OVER_V ? 'over' : 'normal';
}

export type BreakerState = 'closed' | 'open' | 'tripped' | 'unknown';
export function breakerState(closed: boolean | null, autoTrip: boolean | null): BreakerState {
  if (autoTrip) return 'tripped';
  if (closed === null) return 'unknown';
  return closed ? 'closed' : 'open';
}

/**
 * Bus sections: A is fed by INC-01, B by INC-02; a closed bus coupler joins them.
 * Returns which sections are energised.
 */
export function busEnergised(inc01: boolean | null, bc01: boolean | null, inc02: boolean | null): { a: boolean; b: boolean } {
  const a = inc01 === true;
  const b = inc02 === true;
  if (bc01 === true) return { a: a || b, b: a || b };
  return { a, b };
}

/** 2-of-3 interlock: at most two of INC-01, BC-01, INC-02 may be closed (the PLC's own flag wins when present). */
export function interlockOk(flag: boolean | null, closed: (boolean | null)[]): boolean | null {
  if (flag !== null) return flag;
  if (closed.some((c) => c === null)) return null;
  return closed.filter(Boolean).length <= 2;
}

/** "P-01" from a run-feedback alias such as VIDC.P01.Run or PH01.P02.Running (null when it has no pump number). */
export function pumpLabel(alias: string): string | null {
  const m = /(?:^|[._-])P0*(\d{1,2})[._-](?:Run|Running|RunFeedback)$/i.exec(alias);
  return m ? `P-${m[1].padStart(2, '0')}` : null;
}
