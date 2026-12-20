// Pure live-state reducer: REST snapshot + WS snapshot / update (delta) merge.
import type { LiveSnapshot, LiveTag, StreamMessage } from './types';

export interface LiveState {
  tags: Record<string, LiveTag>;
  byAlias: Record<string, string>;
  serverTime: string | null;
  staleAfterSeconds: number | null;
  simulatorRunning: boolean;
  /** Bumped on every change so trend views can append points. */
  revision: number;
}

export const emptyLiveState: LiveState = {
  tags: {}, byAlias: {}, serverTime: null, staleAfterSeconds: null, simulatorRunning: false, revision: 0,
};

function indexAliases(tags: Record<string, LiveTag>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const t of Object.values(tags)) out[t.alias] = t.tagId;
  return out;
}

export function fromSnapshot(prev: LiveState, snap: Pick<LiveSnapshot, 'tags' | 'serverTime' | 'staleAfterSeconds' | 'simulator'>): LiveState {
  const tags: Record<string, LiveTag> = {};
  for (const t of snap.tags) tags[t.tagId] = t;
  return {
    tags,
    byAlias: indexAliases(tags),
    serverTime: snap.serverTime,
    staleAfterSeconds: snap.staleAfterSeconds,
    simulatorRunning: Boolean(snap.simulator?.running),
    revision: prev.revision + 1,
  };
}

/** Applies a delta: changed tags replace their entry, `removed` ids are dropped, the rest is kept. */
export function applyUpdate(prev: LiveState, changed: LiveTag[], removed: string[] = [], serverTime?: string): LiveState {
  if (!changed.length && !removed.length) return serverTime ? { ...prev, serverTime } : prev;
  const tags = { ...prev.tags };
  for (const t of changed) tags[t.tagId] = t;
  for (const id of removed) delete tags[id];
  return { ...prev, tags, byAlias: indexAliases(tags), serverTime: serverTime ?? prev.serverTime, revision: prev.revision + 1 };
}

export function reduceStream(prev: LiveState, msg: StreamMessage): LiveState {
  switch (msg.type) {
    case 'snapshot':
      return fromSnapshot(prev, msg);
    case 'update':
      return applyUpdate(prev, msg.tags ?? [], msg.removed ?? [], msg.serverTime);
    case 'heartbeat':
      return { ...prev, serverTime: msg.serverTime };
    default:
      return prev;
  }
}

export function tagByAlias(state: LiveState, alias: string): LiveTag | undefined {
  const id = state.byAlias[alias];
  return id ? state.tags[id] : undefined;
}

/** True when simulated values are on screen (simulator running or any tag flagged simulation). */
export function simulationActive(state: LiveState): boolean {
  return state.simulatorRunning || Object.values(state.tags).some((t) => t.simulation);
}
