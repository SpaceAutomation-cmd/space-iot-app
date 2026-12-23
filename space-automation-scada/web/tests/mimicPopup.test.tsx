import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EquipmentPopup, READ_ONLY_NOTICE } from '../src/components/EquipmentPopup';
import { PumpHouseMimic } from '../src/components/PumpHouseMimic';
import { EngineApi } from '../src/lib/api';
import { applyUpdate, type LiveState } from '../src/lib/liveStore';
import { A, equipmentById } from '../src/lib/pumpHouse';
import { DEVICE, PROJECT, liveTag, registryOf, stateOf } from './fixtures';

afterEach(cleanup);

function fakeApi() {
  const fetchImpl = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
    const u = String(url);
    if (u.includes('/trends?')) {
      const tagId = new URL(u).searchParams.get('tagIds');
      const b = (ts: string, v: number) => ({ ts, min: v - 0.5, max: v + 0.5, avg: v, last: v, count: 2, goodCount: 2, uncertainCount: 0, badCount: 0 });
      return new Response(JSON.stringify({
        projectId: PROJECT, from: '2026-12-20T07:00:00.000Z', to: '2026-12-20T08:00:00.000Z', bucketSeconds: 15, autoBucket: true, targetBuckets: 300,
        series: [{
          tagId, name: A.pressure, description: null, unit: 'bar', dataType: 'number', euMin: 0, euMax: 10, truncated: false,
          buckets: [b('2026-12-20T07:50:00.000Z', 10), b('2026-12-20T07:55:00.000Z', 12), b('2026-12-20T07:58:00.000Z', 11)],
          summary: { min: 9.5, max: 12.5, avg: 11, last: 11, samples: 6, goodSamples: 6, uncertainSamples: 0, badSamples: 0 },
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ detail: { code: 'NOT_MOCKED', message: u } }), { status: 404 });
  });
  const api = new EngineApi(() => 'tok.en.value', 'http://127.0.0.1:8001', fetchImpl as unknown as typeof fetch);
  return { api, fetchImpl };
}

function Harness({ live, api }: { live: LiveState; api: EngineApi }) {
  const [selected, setSelected] = useState<string | null>(null);
  const eq = selected ? equipmentById(selected) : undefined;
  return (
    <>
      <PumpHouseMimic live={live} registry={registryOf()} onSelect={setSelected} />
      {eq && <EquipmentPopup equipment={eq} live={live} registry={registryOf()} api={api} projectId={PROJECT} onClose={() => setSelected(null)} />}
    </>
  );
}

const baseLive = () => stateOf([
  liveTag(A.p1Run, { value: true, simulation: true }), liveTag(A.p1Fault, { simulation: true }),
  liveTag(A.p1Current, { value: 62.5, raw: 10670, simulation: true }), liveTag(A.p1Cmd, { area: 'do', value: true }),
  liveTag(A.pressure, { value: 4.2, raw: 10720 }),
], true);

describe('Pump House mimic -> Equipment popup', () => {
  it('opens a 4-tab popup when a pump is clicked, showing live status', () => {
    const { api } = fakeApi();
    render(<Harness live={baseLive()} api={api} />);
    expect(screen.queryByTestId('equipment-popup')).toBeNull();
    fireEvent.click(screen.getByTestId('equip-P-01'));
    const popup = screen.getByTestId('equipment-popup');
    expect(within(popup).getByText('Pump P-01')).toBeTruthy();
    expect(within(popup).getByTestId('popup-state').textContent).toBe('RUNNING');
    for (const t of ['status', 'trends', 'diagnostics', 'control']) expect(within(popup).getByTestId(`tab-${t}`)).toBeTruthy();
    const row = within(popup).getByTestId('status-row-current');
    expect(row.textContent).toContain('62.50 A');
    expect(row.textContent).toContain('10670');
    expect(row.textContent).toContain('GOOD');
    expect(row.textContent).toContain('SIM');
    expect(row.textContent).toContain('2026-12-20 08:00:00Z');
  });

  it('opens from the keyboard too, and closes with Escape', () => {
    const { api } = fakeApi();
    render(<Harness live={baseLive()} api={api} />);
    fireEvent.keyDown(screen.getByTestId('equip-MBFV-01'), { key: 'Enter' });
    expect(screen.getByText('Motorized Butterfly Valve MBFV-01')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('equipment-popup')).toBeNull();
  });

  it('Trends tab fetches downsampled /trends (Bearer header, tagIds query) and appends live points', async () => {
    const { api, fetchImpl } = fakeApi();
    const { rerender } = render(<Harness live={baseLive()} api={api} />);
    fireEvent.click(screen.getByTestId('equip-PT-101'));
    fireEvent.click(screen.getByTestId('tab-trends'));
    await waitFor(() => expect(screen.getByTestId('trend-chart')).toBeTruthy());
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toContain(`/api/v1/scada/projects/${PROJECT}/trends?tagIds=${encodeURIComponent(`modbus:${DEVICE}:ai:1`)}`);
    expect(String(url)).toMatch(/&from=.+&to=/);
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer tok.en.value');
    const circlesBefore = screen.getByTestId('trend-chart').querySelector('path.trend-line')!.getAttribute('d')!;
    const next = applyUpdate(baseLive(), [liveTag(A.pressure, { value: 5.1, sourceTime: '2026-12-20T08:00:05Z' })]);
    await act(async () => rerender(<Harness live={next} api={api} />));
    const after = screen.getByTestId('trend-chart').querySelector('path.trend-line')!.getAttribute('d')!;
    expect(after.split('L').length).toBeGreaterThan(circlesBefore.split('L').length);
  });

  it('Diagnostics tab lists modbus tag ids, scaling ranges and wire-break status', () => {
    const { api } = fakeApi();
    const live = stateOf([liveTag(A.pressure, { value: 0, raw: 2000, quality: 'BAD', qualityReason: 'wire_break' })]);
    render(<Harness live={live} api={api} />);
    fireEvent.click(screen.getByTestId('equip-PT-101'));
    fireEvent.click(screen.getByTestId('tab-diagnostics'));
    expect(screen.getByTestId('diag-tagid').textContent).toBe(`modbus:${DEVICE}:ai:1`);
    expect(screen.getByTestId('diag-scaling').textContent).toBe('4000..20000 -> 0..10 bar');
    expect(screen.getByTestId('diag-wirebreak').textContent).toBe('WIRE BREAK (< 3.6 mA)');
  });

  it('Control tab is locked in Read-Only Mode with every action disabled', () => {
    const { api, fetchImpl } = fakeApi();
    render(<Harness live={baseLive()} api={api} />);
    fireEvent.click(screen.getByTestId('equip-P-01'));
    fireEvent.click(screen.getByTestId('tab-control'));
    const panel = screen.getByTestId('control-locked');
    expect(panel.textContent).toContain(READ_ONLY_NOTICE);
    expect(READ_ONLY_NOTICE).toBe('Read-Only Mode (Phase 1B — Remote Control Disabled)');
    const buttons = within(panel).getAllByRole('button');
    expect(buttons.length).toBe(3);
    for (const b of buttons) {
      expect((b as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(b);
    }
    expect(fetchImpl).not.toHaveBeenCalled(); // no command is ever sent
  });
});
