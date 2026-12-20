// Shapes returned by the Space Automation SCADA Engine (contracts/api/API_CONTRACTS.md §3, §3A).

export type Quality = 'GOOD' | 'BAD' | 'STALE';
export type Area = 'di' | 'do' | 'ai';

/** One item of GET /projects/{id}/live `tags` and of WS snapshot/update `tags`. */
export interface LiveTag {
  tagId: string;
  alias: string;
  deviceId: string;
  area: Area;
  address: number;
  dataType: 'bool' | 'number';
  value: boolean | number | null;
  raw: boolean | number | null;
  engineeringUnit: string | null;
  quality: Quality;
  qualityReason: string | null;
  sourceTime: string | null;
  receivedAt: string | null;
  simulation: boolean;
}

export interface LiveSnapshot {
  projectId: string;
  serverTime: string;
  staleAfterSeconds: number;
  simulator: { running: boolean };
  tags: LiveTag[];
  byAlias: Record<string, string>;
}

export interface Scaling {
  rawMin: number;
  rawMax: number;
  euMin: number;
  euMax: number;
}

export interface Diagnostics {
  kind: 'none' | '4-20mA';
  wireBreakBelowMa: number;
  overRangeAboveMa: number;
}

/** GET /projects/{id}/plc-tags item (registry configuration). */
export interface PlcTag {
  tagId: string;
  alias: string;
  deviceId: string;
  area: Area;
  address: number;
  dataType: 'bool' | 'number';
  access: 'read';
  description: string | null;
  engineeringUnit: string | null;
  scaling?: Scaling | null;
  diagnostics?: Diagnostics | null;
  historyDeadband?: number | null;
}

export interface PlcDevice {
  id: string;
  projectId: string;
  name: string;
  tagPrefix: string;
  protocol: 'modbus_tcp';
  host: string;
  port: number;
  unitId: number;
  di: { start: number; count: number };
  do: { start: number; count: number };
  ai: { start: number; count: number };
  pollIntervalMs: number;
  enabled: boolean;
  description: string | null;
  tagCount?: number;
}

export interface Project {
  id: string;
  name: string;
  description: string | null;
  schemaVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface HistoryPoint {
  ts: string;
  value: boolean | number | null;
  quality: Quality | null;
  qualityReason: string | null;
  simulation: boolean;
}

export interface HistoryResponse {
  projectId: string;
  tagId: string;
  from: string;
  to: string;
  count: number;
  truncated: boolean;
  points: HistoryPoint[];
}

export interface EngineHealth {
  status: 'ok' | 'degraded' | 'unavailable' | string;
  service?: string;
  version?: string;
  dependencies?: Record<string, { status: string; [k: string]: unknown }>;
}

export interface Me {
  id: string;
  name: string;
  role: string;
  canAccessScada: boolean;
}

/** WebSocket server messages (§3A "WebSocket stream"). */
export type StreamMessage =
  | { type: 'snapshot'; projectId: string; serverTime: string; staleAfterSeconds: number; simulator: { running: boolean }; tags: LiveTag[] }
  | { type: 'update'; serverTime: string; tags: LiveTag[]; removed?: string[] }
  | { type: 'heartbeat'; serverTime: string }
  | { type: 'error'; code: string; message: string };
