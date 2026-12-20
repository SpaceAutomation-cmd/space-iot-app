import { describe, expect, it } from 'vitest';
import { applyUpdate, emptyLiveState, reduceStream, simulationActive, tagByAlias } from '../src/lib/liveStore';
import { NOW, PROJECT, liveTag, stateOf } from './fixtures';

describe('live store: snapshot + delta merge', () => {
  it('snapshot replaces all tags and indexes aliases', () => {
    const s = reduceStream(emptyLiveState, {
      type: 'snapshot', projectId: PROJECT, serverTime: NOW, staleAfterSeconds: 90, simulator: { running: true },
      tags: [liveTag('PH01.Sump.Level'), liveTag('PH01.P01.Run')],
    });
    expect(Object.keys(s.tags)).toHaveLength(2);
    expect(tagByAlias(s, 'PH01.P01.Run')?.area).toBe('di');
    expect(s.simulatorRunning).toBe(true);
  });

  it('update merges only changed tags and keeps the rest', () => {
    const s0 = stateOf([liveTag('PH01.Sump.Level', { value: 1 }), liveTag('PH01.P01.Run', { value: false })]);
    const s1 = reduceStream(s0, { type: 'update', serverTime: 'later', tags: [liveTag('PH01.P01.Run', { value: true })] });
    expect(tagByAlias(s1, 'PH01.P01.Run')?.value).toBe(true);
    expect(tagByAlias(s1, 'PH01.Sump.Level')?.value).toBe(1);
    expect(s1.serverTime).toBe('later');
    expect(s1.revision).toBe(s0.revision + 1);
  });

  it('update drops removed tag ids and their aliases', () => {
    const run = liveTag('PH01.P01.Run');
    const s1 = applyUpdate(stateOf([run, liveTag('PH01.Sump.Level')]), [], [run.tagId]);
    expect(s1.tags[run.tagId]).toBeUndefined();
    expect(s1.byAlias['PH01.P01.Run']).toBeUndefined();
  });

  it('heartbeat only moves server time; renamed alias is re-indexed', () => {
    const s0 = stateOf([liveTag('PH01.P01.Run')]);
    const hb = reduceStream(s0, { type: 'heartbeat', serverTime: 'hb' });
    expect(hb.tags).toBe(s0.tags);
    const renamed = applyUpdate(s0, [{ ...liveTag('PH01.P01.Run'), alias: 'P1_RUN' }]);
    expect(renamed.byAlias.P1_RUN).toBeDefined();
    expect(renamed.byAlias['PH01.P01.Run']).toBeUndefined();
  });

  it('simulation is active when the simulator runs or any tag is simulated', () => {
    expect(simulationActive(stateOf([liveTag('PH01.P01.Run')]))).toBe(false);
    expect(simulationActive(stateOf([liveTag('PH01.P01.Run', { simulation: true })]))).toBe(true);
    expect(simulationActive(stateOf([], true))).toBe(true);
  });
});
