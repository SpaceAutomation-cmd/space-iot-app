import { fromSnapshot, emptyLiveState, type LiveState } from '../src/lib/liveStore';
import { DEMO_TAGS } from '../src/lib/pumpHouse';
import type { LiveTag, PlcTag } from '../src/lib/types';

export const DEVICE = 'a1b2c3d4e5f6a1b2c3d4e5f6';
export const PROJECT = 'f0f0f0f0f0f0f0f0f0f0f0f0';
export const NOW = '2026-12-20T08:00:00Z';

export function liveTag(alias: string, patch: Partial<LiveTag> = {}): LiveTag {
  const spec = DEMO_TAGS.find((s) => s.alias === alias);
  const area = spec?.area ?? 'ai';
  const address = spec?.address ?? 0;
  return {
    tagId: `modbus:${DEVICE}:${area}:${address}`, alias, deviceId: DEVICE, area, address,
    dataType: area === 'ai' ? 'number' : 'bool',
    value: area === 'ai' ? 1.5 : false, raw: area === 'ai' ? 8000 : false,
    engineeringUnit: spec?.engineeringUnit ?? null, quality: 'GOOD', qualityReason: null,
    sourceTime: NOW, receivedAt: NOW, simulation: false, ...patch,
  };
}

export function stateOf(tags: LiveTag[], simulatorRunning = false): LiveState {
  return fromSnapshot(emptyLiveState, { tags, serverTime: NOW, staleAfterSeconds: 90, simulator: { running: simulatorRunning } });
}

export function registryOf(): Record<string, PlcTag> {
  const out: Record<string, PlcTag> = {};
  for (const s of DEMO_TAGS) {
    out[s.alias] = {
      tagId: `modbus:${DEVICE}:${s.area}:${s.address}`, alias: s.alias, deviceId: DEVICE, area: s.area, address: s.address,
      dataType: s.area === 'ai' ? 'number' : 'bool', access: 'read', description: s.description,
      engineeringUnit: s.engineeringUnit ?? null, scaling: s.scaling ?? null, diagnostics: s.diagnostics ?? null, historyDeadband: null,
    };
  }
  return out;
}

/** Records every instance; tests drive open / message / close by hand. */
export class FakeSocket {
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(public url: string) { FakeSocket.instances.push(this); }
  send(data: string) { this.sent.push(data); }
  close(code?: number, reason?: string) { this.closedWith = { code, reason }; this.readyState = 3; }
  // test drivers
  open() { this.readyState = 1; this.onopen?.({}); }
  message(obj: unknown) { this.onmessage?.({ data: JSON.stringify(obj) }); }
  serverClose(code: number, reason = '') { this.readyState = 3; this.onclose?.({ code, reason }); }
}
