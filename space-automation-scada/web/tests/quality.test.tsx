import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { PumpHouseMimic } from '../src/components/PumpHouseMimic';
import { QualityBadge } from '../src/components/QualityBadge';
import { A, pumpState, sumpReading, valveState, wireBreakStatus } from '../src/lib/pumpHouse';
import { liveTag, registryOf, stateOf } from './fixtures';

afterEach(cleanup);

describe('QualityBadge', () => {
  it('renders GOOD without a reason', () => {
    render(<QualityBadge quality="GOOD" reason={null} />);
    const b = screen.getByTestId('quality-badge');
    expect(b.dataset.quality).toBe('GOOD');
    expect(b.className).toContain('badge-good');
    expect(b.textContent).toBe('GOOD');
  });

  it('renders BAD with a WIRE BREAK reason', () => {
    render(<QualityBadge quality="BAD" reason="wire_break" />);
    const b = screen.getByTestId('quality-badge');
    expect(b.className).toContain('badge-bad');
    expect(b.textContent).toBe('BAD · WIRE BREAK');
  });

  it('renders STALE (and missing data as STALE · NO DATA)', () => {
    const { unmount } = render(<QualityBadge quality="STALE" reason="stale" />);
    expect(screen.getByTestId('quality-badge').className).toContain('badge-stale');
    expect(screen.getByTestId('quality-badge').textContent).toBe('STALE · NO UPDATE');
    unmount();
    render(<QualityBadge quality="NO_DATA" />);
    expect(screen.getByTestId('quality-badge').textContent).toBe('STALE · NO DATA');
  });
});

describe('wire-break diagnostics', () => {
  const diag = registryOf()[A.pressure].diagnostics;
  it('maps reasons to labels and tones', () => {
    expect(wireBreakStatus(liveTag(A.pressure, { quality: 'BAD', qualityReason: 'wire_break' }), diag)).toEqual({ label: 'WIRE BREAK (< 3.6 mA)', tone: 'bad' });
    expect(wireBreakStatus(liveTag(A.pressure, { quality: 'BAD', qualityReason: 'out_of_range' }), diag).tone).toBe('bad');
    expect(wireBreakStatus(liveTag(A.pressure, { quality: 'STALE', qualityReason: 'stale' }), diag).tone).toBe('stale');
    expect(wireBreakStatus(liveTag(A.pressure), diag)).toEqual({ label: 'Loop OK (4–20 mA)', tone: 'good' });
    expect(wireBreakStatus(liveTag(A.p1Run), null).tone).toBe('muted');
  });

  it('instrument plates on the mimic show GOOD / BAD · WIRE BREAK / STALE', () => {
    const live = stateOf([
      liveTag(A.pressure, { value: 4.2 }),
      liveTag(A.flow, { value: 0, quality: 'BAD', qualityReason: 'wire_break', raw: 2.1 }),
      liveTag(A.sumpLevel, { value: 3, quality: 'STALE', qualityReason: 'stale' }),
    ]);
    render(<PumpHouseMimic live={live} registry={registryOf()} onSelect={() => {}} />);
    expect(screen.getByTestId('quality-PT-101').textContent).toBe('GOOD');
    expect(screen.getByTestId('value-PT-101').textContent).toContain('4.20');
    expect(screen.getByTestId('quality-FT-101').textContent).toBe('BAD · WIRE BREAK');
    expect(screen.getByTestId('quality-LT-101').textContent).toBe('STALE · NO UPDATE');
    expect(screen.getByTestId('quality-IT-01').textContent).toBe('STALE · NO DATA'); // no tag at all
  });
});

describe('equipment state rules', () => {
  it('pump: RUNNING / STOPPED / FAULT / STALE', () => {
    expect(pumpState(liveTag(A.p1Run, { value: true }), liveTag(A.p1Fault))).toBe('RUNNING');
    expect(pumpState(liveTag(A.p1Run), liveTag(A.p1Fault))).toBe('STOPPED');
    expect(pumpState(liveTag(A.p1Run, { value: true }), liveTag(A.p1Fault, { value: true }))).toBe('FAULT');
    expect(pumpState(liveTag(A.p1Run, { quality: 'BAD', qualityReason: 'comm_error', value: null }), liveTag(A.p1Fault))).toBe('FAULT');
    expect(pumpState(liveTag(A.p1Run, { quality: 'STALE', qualityReason: 'stale' }), liveTag(A.p1Fault))).toBe('STALE');
    expect(pumpState(undefined, undefined)).toBe('STALE');
  });

  it('valve: OPEN / CLOSED / TRAVEL / FAULT / STALE', () => {
    expect(valveState(liveTag(A.v1Open, { value: true }), liveTag(A.v1Closed))).toBe('OPEN');
    expect(valveState(liveTag(A.v1Open), liveTag(A.v1Closed, { value: true }))).toBe('CLOSED');
    expect(valveState(liveTag(A.v1Open), liveTag(A.v1Closed))).toBe('TRAVEL');
    expect(valveState(liveTag(A.v1Open, { value: true }), liveTag(A.v1Closed, { value: true }))).toBe('FAULT');
    expect(valveState(liveTag(A.v1Open, { quality: 'STALE' }), liveTag(A.v1Closed))).toBe('STALE');
  });

  it('sump: % of EU span with LOW / HIGH alarms only on GOOD quality', () => {
    const sc = registryOf()[A.sumpLevel].scaling;
    expect(sumpReading(liveTag(A.sumpLevel, { value: 0.6 }), sc)).toMatchObject({ pct: 10, low: true, high: false });
    expect(sumpReading(liveTag(A.sumpLevel, { value: 5.4 }), sc)).toMatchObject({ high: true, low: false });
    expect(sumpReading(liveTag(A.sumpLevel, { value: 0.6, quality: 'BAD', qualityReason: 'wire_break' }), sc).low).toBe(false);
  });

  it('mimic colours pumps by state and lights the sump alarm', () => {
    const live = stateOf([
      liveTag(A.p1Run, { value: true }), liveTag(A.p1Fault),
      liveTag(A.p2Run), liveTag(A.p2Fault, { value: true }),
      liveTag(A.p3Run, { quality: 'STALE', qualityReason: 'stale' }), liveTag(A.p3Fault),
      liveTag(A.sumpLevel, { value: 5.5 }),
    ]);
    render(<PumpHouseMimic live={live} registry={registryOf()} onSelect={() => {}} />);
    expect(screen.getByTestId('state-P-01').textContent).toBe('RUNNING');
    expect(screen.getByTestId('state-P-02').textContent).toBe('FAULT');
    expect(screen.getByTestId('state-P-03').textContent).toBe('STALE');
    expect(screen.getByTestId('sump-high').getAttribute('data-on')).toBe('true');
    expect(screen.getByTestId('sump-level').textContent).toBe('5.50 m');
  });
});
