/**
 * 4G controller runtime: telemetry ingestion, live state, command lifecycle, timeouts,
 * history sampling and room-scoped Socket.io emits.
 *
 * ONE ACTIVE INSTANCE AT A TIME (M-06). Live state, per-controller processing queues and the
 * status tracker are held in this process's memory. Everything needed after a restart is in
 * MongoDB: the last state snapshot (persisted at least every SNAPSHOT_PERSIST_INTERVAL_MS), the
 * stored status and every command (ControllerCommand), so a restarted process restores its live
 * map with restoreLiveState() and tick() times out commands the previous process left open.
 *
 * Coordination: `deps.isActive` (server.ts: a Redis leader lock in aws / cloud MQTT modes, see
 * services/controllerLeadership.ts) decides which instance owns the runtime. A standby instance
 * ingests nothing, runs no timers' work and refuses commands with 503 CONTROLLER_STANDBY, so two
 * instances never double-publish, double-confirm or write conflicting status. When it takes over
 * it reloads from MongoDB (resumeAsLeader). This is failover, not scale-out: all controller
 * traffic is handled by the leader. With the local Aedes broker each instance has its own broker,
 * so the service is always active there and multi-instance local mode remains unsupported.
 *
 * Safety properties:
 *   - Commands are refused unless CONTROLLER_COMMANDS_ENABLED === 'true' (default: off).
 *   - Commands are refused unless the controller is live (telemetry <= 6 s old).
 *   - Commands are published once, at QoS 0, and never re-published or replayed. A lost
 *     command surfaces as TIMEOUT, never as a late physical action.
 *   - CONFIRMED is set only when later telemetry reports the requested state.
 *   - Phase 2C: every DO command is checked against the controller's enabled interlocks and
 *     permissives immediately before publishing (409 INTERLOCK_BLOCKED). Missing or stale sensor
 *     data blocks (fail-safe). There is no bypass parameter.
 */
import crypto from 'crypto';
import { NetworkDevice } from '../models/NetworkDevice';
import { ControllerCommand, IControllerCommand, OPEN_COMMAND_STATUSES, CommandFailureReason } from '../models/ControllerCommand';
import { ControllerTelemetry } from '../models/ControllerTelemetry';
import {
  ControllerCellular, ControllerChannels, ControllerIoConfig, ControllerLinkState, ControllerState, cellularFrom,
  COMMAND_TIMEOUT_MS, SNAPSHOT_PERSIST_INTERVAL_MS, HISTORY_MIN_CHANGE_GAP_MS,
  commandTopic, computeLinkState, controllerRoom, detectReboot, genericStatusFor, isOfflineWill,
  historySampleReason, observedValue, parseControllerTopic, parseTelemetry, stateChanged, effectiveIo,
  telemetryConfirmsCommand, validateCommand,
  PRESENCE_EMIT_MIN_GAP_MS, PRESENCE_LOG_MIN_GAP_MS, PRESENCE_LOOKUPS_PER_MINUTE, PRESENCE_PERSIST_MIN_GAP_MS,
  TELEMETRY_BURST, TELEMETRY_RATE_PER_S, buildCommandPayload, parseCommandAck,
} from './controllerProtocol';
import { ActivityLog } from '../models/ActivityLog';
import {
  AuthFailureReason, PresenceChange, PresenceEntry, PresenceEvent, PresenceSink, PresenceTracker,
  entryFromStored, publicPresence, toStored,
} from './controllerPresence';
import type { ControllerAuthFailure, ControllerVerification } from './mqttAcl';
import { verifySecret } from './controllerCredentials';
import { InterlockHit, evaluateInterlocks, needsAlarmState, normalizeRules } from './controllerInterlocks';
import { Alarm } from '../models/Alarm';
import type { AlarmSourceContext } from './controllerAlarmEngine';
import { controllerSubscriptionEnabled } from './controllerSubscription';

/**
 * Local-broker credential check for a controller login. Returns a reason category only (for
 * the owner's diagnostics); the MQTT client always receives the same refusal. The password and
 * the stored hash never leave this function.
 */
export async function verifyControllerLogin(controllerId: string, password: string): Promise<ControllerVerification> {
  const device: any = await NetworkDevice.findOne({ 'controller.controllerId': controllerId })
    .select('+controller.mqttPasswordHash');
  if (!device) return { ok: false, reason: 'unknown_controller' };
  const deviceId = String(device._id);
  const hash = device.controller?.mqttPasswordHash;
  if (!hash) return { ok: false, reason: 'credentials_not_issued', deviceId };
  return (await verifySecret(password, hash)) ? { ok: true, deviceId } : { ok: false, reason: 'bad_credentials', deviceId };
}

/** Activity-log action per presence event, most significant first (used to label summaries). */
const PRESENCE_LOG_ACTIONS: Array<[PresenceEvent, string]> = [
  ['flapping_started', 'CONTROLLER_MQTT_FLAPPING'],
  ['takeover', 'CONTROLLER_MQTT_SESSION_TAKEOVER'],
  ['auth_failure', 'CONTROLLER_MQTT_AUTH_FAILED'],
  ['disconnected', 'CONTROLLER_MQTT_DISCONNECTED'],
  ['connected', 'CONTROLLER_MQTT_CONNECTED'],
  ['flapping_cleared', 'CONTROLLER_MQTT_FLAPPING_CLEARED'],
];

/** In-memory counters for refused logins that cannot be attributed to a known controller. */
export interface UnattributedAuthFailureStats {
  total: number;
  byReason: Partial<Record<AuthFailureReason, number>>;
  /** Failures not looked up because the per-minute lookup budget was spent. */
  lookupsSkipped: number;
}

export const commandsEnabled = (): boolean => process.env.CONTROLLER_COMMANDS_ENABLED === 'true';

/**
 * The two 4G controller switches, as read-only booleans for GET /api/health and the controller list
 * (audit P1-7). No configuration values, only whether each feature is on:
 *  - controllerMqttSubscribe: controller state reaches this backend. Always true while this process
 *    runs the in-process (local) broker, which sees every publish; on an external broker (cloud / AWS
 *    or the local fallback) only with CONTROLLER_MQTT_SUBSCRIBE=true. False → every controller shows
 *    offline because no telemetry arrives.
 *  - controllerCommandsEnabled: CONTROLLER_COMMANDS_ENABLED=true. False → commands are refused.
 */
export function controllerFeatureFlags(): { controllerMqttSubscribe: boolean; controllerCommandsEnabled: boolean } {
  return {
    controllerMqttSubscribe: controllerService.isPresenceSupported() || controllerSubscriptionEnabled(),
    controllerCommandsEnabled: commandsEnabled(),
  };
}

export interface ControllerServiceDeps {
  /** Publish a command payload. Must reject if it could not be handed to the broker. */
  publish: (topic: string, payload: string) => Promise<void>;
  /** Whether the backend's own MQTT client is currently connected to the broker. */
  isBrokerConnected: () => boolean;
  /** Emit to a Socket.io room (never a global broadcast). */
  emit: (room: string, event: string, data: unknown) => void;
  now?: () => number;
  /**
   * True while this instance owns the 4G controller runtime (M-06). Absent = always (single
   * instance). A throwing check counts as standby: fail safe, nothing is published.
   */
  isActive?: () => boolean;
  /** Phase 2A alarm engine (services/controllerAlarmEngine.ts). Absent = no alarm evaluation. */
  alarms?: {
    evaluate: (ctx: AlarmSourceContext, state: ControllerState) => Promise<void>;
    reconcile: (ctx: AlarmSourceContext) => Promise<void>;
  };
}

export class ControllerServiceError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    /** Extra machine-readable context returned to the client (e.g. the triggered interlocks). */
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ControllerServiceError';
  }
}

interface LiveEntry {
  deviceId: string;
  controllerId: string;
  /** Owner, name and channel configuration for alarm evaluation (refreshed on channel updates). */
  owner?: string;
  name?: string;
  channels?: ControllerChannels;
  /** The controller's I/O counts (controller.io, or the model's for older controllers). */
  io: ControllerIoConfig;
  lastTelemetryAt?: number;
  /** When the broker delivered the controller's last will ("offline", FW-04); memory only. */
  offlineWillAt?: number;
  lastUptimeS?: number;
  state?: ControllerState;
  firmwareVersion?: string;
  /** Latest signal / operator / supply values reported in telemetry (memory only). */
  cellular?: ControllerCellular;
  rebootedAt?: number;
  link: ControllerLinkState;
  lastSampleAt?: number;
  lastSampledState?: ControllerState;
  lastPersistAt?: number;
  lastPersistedState?: ControllerState;
  pendingRejects: number;
  lastRejectWriteAt?: number;
  /** Firmware wire protocol from the latest valid telemetry (1 = text commands, 2 = JSON + ACK). */
  protocolVersion?: number;
  /** Inbound flood guard (token bucket). */
  floodTokens?: number;
  floodRefillAt?: number;
  floodDropped: number;
  lastFloodLogAt?: number;
}

const UNKNOWN_CACHE_MS = 60_000;
const REJECT_WRITE_GAP_MS = 5_000;
const TICK_MS = 2_000;
const CLIENT_REQUEST_ID_REGEX = /^[A-Za-z0-9-]{8,64}$/;

export function publicCommand(c: IControllerCommand | any) {
  return {
    commandId: c.commandId,
    channel: c.channel,
    kind: c.kind,
    requestedValue: c.requestedValue,
    expectedValue: c.expectedValue,
    status: c.status,
    noChangeExpected: !!c.noChangeExpected,
    failureReason: c.failureReason,
    observedValue: c.observedValue,
    protocolVersion: c.protocolVersion ?? 1,
    ackedAt: c.ackedAt,
    rejectCode: c.rejectCode,
    createdAt: c.createdAt,
    sentAt: c.sentAt,
    resolvedAt: c.resolvedAt,
    expiresAt: c.expiresAt,
  };
}

export class ControllerService implements PresenceSink {
  private deps: ControllerServiceDeps | null = null;
  private live = new Map<string, LiveEntry>();
  private unknownUntil = new Map<string, number>();
  private queues = new Map<string, Promise<unknown>>();
  private lastBrokerConnected: boolean | undefined;
  private timer: NodeJS.Timeout | null = null;
  private lastUnknownLogAt = 0;
  // MQTT connection presence (D3.3). Separate from the telemetry live map on purpose.
  private presence = new PresenceTracker();
  private presenceSupported = false;
  private sessionDevice = new WeakMap<object, string>();
  private unattributed: UnattributedAuthFailureStats = { total: 0, byReason: {}, lookupsSkipped: 0 };
  private lookupWindowStart = 0;
  private lookupsInWindow = 0;

  init(deps: ControllerServiceDeps): void {
    this.deps = deps;
  }

  /** Load controllers that were online before a restart so the tracker can expire them. */
  async start(): Promise<void> {
    await this.restoreLiveState();
    await this.loadPresence().catch((e) => console.error('[Controllers] presence load error:', e));
    if (!this.timer) {
      this.timer = setInterval(() => { this.tick().catch((e) => console.error('[Controllers] tick error:', e)); }, TICK_MS);
      this.timer.unref?.();
    }
  }

  /** Whether this instance owns the controller runtime now (deps.isActive; default true). */
  isActive(): boolean {
    if (!this.deps?.isActive) return true;
    try { return !!this.deps.isActive(); } catch { return false; }
  }

  /**
   * This instance just took over the controller runtime (leader lock gained): drop whatever it
   * held from an earlier term and reload the live map from MongoDB, as after a restart.
   */
  async resumeAsLeader(): Promise<void> {
    this.live.clear();
    this.unknownUntil.clear();
    await this.restoreLiveState();
    console.log(`[Controllers] Active instance: restored ${this.live.size} controller(s) from MongoDB`);
  }

  /** This instance lost the leader lock: forget live state (the new leader owns it now). */
  standDown(): void {
    this.live.clear();
    this.unknownUntil.clear();
    console.log('[Controllers] Standby instance: 4G controller telemetry and commands are handled by the active instance');
  }

  /**
   * Restart recovery: controllers stored as online, with their last persisted state snapshot.
   * Only the active instance corrects stale stored status.
   */
  async restoreLiveState(): Promise<void> {
    const docs = await NetworkDevice.find(
      { 'controller.controllerId': { $exists: true }, status: 'online' },
      { _id: 1, controller: 1, owner: 1, name: 1 }
    );
    for (const d of docs as any[]) {
      const c = d.controller;
      if (!c?.controllerId) continue;
      this.live.set(c.controllerId, this.entryFromDoc(d));
    }
    // A controller stored as 'online' whose last telemetry is already too old (e.g. it powered off
    // while the backend was down) starts 'offline' in memory, so tick() sees no transition and would
    // never correct the stored status: correct it now and tell any open view.
    if (!this.isActive()) return;
    for (const entry of this.live.values()) {
      if (entry.link !== 'offline' && entry.link !== 'provisioning') continue;
      this.emitStatus(entry);
      await NetworkDevice.updateOne({ _id: entry.deviceId, status: 'online' }, { $set: { status: 'offline' } })
        .catch((e: unknown) => console.error('[Controllers] status write error:', e));
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Reset all in-memory state (tests only). */
  reset(): void {
    this.stop();
    this.live.clear();
    this.unknownUntil.clear();
    this.queues.clear();
    this.lastBrokerConnected = undefined;
    this.presence.clear();
    this.presenceSupported = false;
    this.sessionDevice = new WeakMap();
    this.unattributed = { total: 0, byReason: {}, lookupsSkipped: 0 };
    this.lookupWindowStart = 0;
    this.lookupsInWindow = 0;
  }

  private get d(): ControllerServiceDeps {
    if (!this.deps) throw new Error('ControllerService not initialised');
    return this.deps;
  }

  private now(): number {
    return this.deps?.now ? this.deps.now() : Date.now();
  }

  private emitTo(deviceId: string, event: string, data: unknown): void {
    try { this.d.emit(controllerRoom(deviceId), event, data); } catch (e) { console.error('[Controllers] emit error:', e); }
  }

  /** Serialize all work for one controller (telemetry + commands) to avoid races. */
  private enqueue<T>(controllerId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(controllerId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.queues.set(controllerId, tail);
    tail.then(() => { if (this.queues.get(controllerId) === tail) this.queues.delete(controllerId); });
    return next;
  }

  private entryFromDoc(doc: any): LiveEntry {
    const c = doc.controller ?? {};
    const lastTelemetryAt = c.lastTelemetryAt ? new Date(c.lastTelemetryAt).getTime() : undefined;
    return {
      deviceId: String(doc._id),
      controllerId: c.controllerId,
      ...(doc.owner ? { owner: String(doc.owner) } : {}),
      ...(typeof doc.name === 'string' ? { name: doc.name } : {}),
      ...(c.channels ? { channels: JSON.parse(JSON.stringify(c.channels)) } : {}),
      io: effectiveIo(c),
      lastTelemetryAt,
      lastUptimeS: c.lastUptimeS,
      state: c.state?.di ? { di: [...c.state.di], do: [...c.state.do], aiV: [...c.state.aiV], aoV: [...c.state.aoV], uptimeS: c.state.uptimeS } : undefined,
      firmwareVersion: c.firmwareVersion,
      rebootedAt: c.lastRebootDetectedAt ? new Date(c.lastRebootDetectedAt).getTime() : undefined,
      link: computeLinkState(lastTelemetryAt, this.now()),
      lastPersistAt: lastTelemetryAt,
      lastPersistedState: c.state?.di ? c.state : undefined,
      pendingRejects: 0,
      protocolVersion: typeof c.protocolVersion === 'number' ? c.protocolVersion : undefined,
      floodDropped: 0,
    };
  }

  /** Token bucket: true when this inbound message may be processed. Excess is dropped and counted. */
  private admit(entry: LiveEntry, now: number): boolean {
    const last = entry.floodRefillAt ?? now;
    const tokens = Math.min(TELEMETRY_BURST, (entry.floodTokens ?? TELEMETRY_BURST) + ((now - last) / 1000) * TELEMETRY_RATE_PER_S);
    entry.floodRefillAt = now;
    if (tokens < 1) {
      entry.floodTokens = tokens;
      entry.floodDropped += 1;
      if (entry.lastFloodLogAt === undefined || now - entry.lastFloodLogAt > 60_000) {
        entry.lastFloodLogAt = now;
        console.warn(`[Controllers] Inbound rate limit exceeded for ${entry.controllerId}; excess messages dropped (total ${entry.floodDropped})`);
      }
      return false;
    }
    entry.floodTokens = tokens - 1;
    return true;
  }

  private async getEntry(controllerId: string): Promise<LiveEntry | null> {
    const cached = this.live.get(controllerId);
    if (cached) return cached;
    const blockedUntil = this.unknownUntil.get(controllerId);
    if (blockedUntil && blockedUntil > this.now()) return null;
    const doc = await NetworkDevice.findOne({ 'controller.controllerId': controllerId }, { _id: 1, controller: 1, owner: 1, name: 1 });
    if (!doc) {
      this.unknownUntil.set(controllerId, this.now() + UNKNOWN_CACHE_MS);
      if (this.now() - this.lastUnknownLogAt > 60_000) {
        this.lastUnknownLogAt = this.now();
        console.warn('[Controllers] Dropping telemetry for unknown controller ID');
      }
      return null;
    }
    const entry = this.entryFromDoc(doc);
    this.live.set(controllerId, entry);
    return entry;
  }

  /** Forget a controller (on delete). Its telemetry will be dropped from now on. */
  forget(controllerId: string): void {
    this.live.delete(controllerId);
    this.presence.delete(controllerId);
    this.unknownUntil.set(controllerId, this.now() + UNKNOWN_CACHE_MS);
  }

  // ─── MQTT ingestion ──────────────────────────────────────────────────────────

  /** Entry point from the shared MQTT router. Only controllers/{id}/state and /ack are processed. */
  handleMessage(topic: string, payload: Buffer | string): Promise<void> {
    const parsed = parseControllerTopic(topic);
    if (!parsed) return Promise.resolve();
    // Standby instance (M-06): the active one ingests; processing here too would double every write.
    if (!this.isActive()) return Promise.resolve();
    if (parsed.kind === 'state') return this.enqueue(parsed.controllerId, () => this.ingest(parsed.controllerId, payload));
    if (parsed.kind === 'ack') return this.enqueue(parsed.controllerId, () => this.ingestAck(parsed.controllerId, payload));
    return Promise.resolve();
  }

  private async ingest(controllerId: string, payload: Buffer | string): Promise<void> {
    const entry = await this.getEntry(controllerId);
    if (!entry) return;
    const now = this.now();
    if (!this.admit(entry, now)) return;

    if (isOfflineWill(payload)) {
      await this.ingestOfflineWill(entry, now);
      return;
    }
    const parsed = parseTelemetry(payload, entry.io);
    if (!parsed.ok) {
      await this.recordRejection(entry, parsed.reason, now);
      return;
    }
    const t = parsed.telemetry;
    const state: ControllerState = { di: t.di, do: t.do, aiV: t.aiV, aoV: t.aoV, uptimeS: t.uptimeS };
    const rebooted = detectReboot(entry.lastUptimeS, t.uptimeS);
    const prevLink = this.linkOf(entry, entry.lastTelemetryAt, now);

    entry.lastTelemetryAt = now;
    entry.offlineWillAt = undefined;   // valid telemetry after a last will: the controller is back
    entry.lastUptimeS = t.uptimeS;
    entry.state = state;
    entry.link = 'live';
    if (t.firmwareVersion) entry.firmwareVersion = t.firmwareVersion;
    const cellular = cellularFrom(t);
    if (cellular) entry.cellular = { ...entry.cellular, ...cellular };
    // Latest telemetry is authoritative: a reflashed prototype (no `proto`) goes back to text commands.
    const protocolChanged = (entry.protocolVersion ?? 1) !== (t.protocolVersion ?? 1);
    entry.protocolVersion = t.protocolVersion ?? 1;
    if (rebooted) entry.rebootedAt = now;

    this.emitTo(entry.deviceId, 'controllerTelemetry', {
      deviceId: entry.deviceId,
      receivedAt: new Date(now).toISOString(),
      state,
      rebooted,
      ...(t.firmwareVersion ? { firmwareVersion: t.firmwareVersion } : {}),
      ...(t.rssiDbm !== undefined ? { rssiDbm: t.rssiDbm } : {}),
      ...(t.csq !== undefined ? { csq: t.csq } : {}),
      ...(t.operator !== undefined ? { operator: t.operator } : {}),
      ...(t.supplyMv !== undefined ? { supplyMv: t.supplyMv } : {}),
      protocolVersion: entry.protocolVersion,
    });
    if (prevLink !== 'live') this.emitStatus(entry);

    if (rebooted) {
      // Outputs were reset by the reboot; open commands can no longer be correlated. No replay.
      await this.resolveOpenCommands(entry.deviceId, 'FAILED', 'controller_rebooted');
    } else {
      await this.confirmCommands(entry, state, now);
    }

    await this.evaluateAlarms(entry, state);
    await this.sampleHistory(entry, state, rebooted, now);
    await this.persistSnapshot(entry, state, rebooted, prevLink !== 'live' || protocolChanged, now);
  }

  /**
   * The broker published the controller's last will: its session died without a DISCONNECT. The
   * controller is offline now (not after OFFLINE_AFTER_MS) until its next valid telemetry. A will
   * from a controller that never reported stays 'provisioning'. Not a rejected message.
   */
  private async ingestOfflineWill(entry: LiveEntry, now: number): Promise<void> {
    if (entry.lastTelemetryAt === undefined) return;
    entry.offlineWillAt = now;
    if (entry.link === 'offline') return;
    entry.link = 'offline';
    this.emitStatus(entry);
    await NetworkDevice.updateOne({ _id: entry.deviceId, status: 'online' }, { $set: { status: 'offline' } })
      .catch((e: unknown) => console.error('[Controllers] status write error:', e));
  }

  /** Link state from telemetry age, except 'offline' while a last will is newer than the last telemetry. */
  private linkOf(entry: LiveEntry | undefined, lastTelemetryAt: number | undefined, now: number): ControllerLinkState {
    const will = entry?.offlineWillAt;
    if (will !== undefined && lastTelemetryAt !== undefined && will >= lastTelemetryAt) return 'offline';
    return computeLinkState(lastTelemetryAt, now);
  }

  private alarmContext(entry: LiveEntry): AlarmSourceContext | null {
    if (!entry.owner) return null;
    return { deviceId: entry.deviceId, owner: entry.owner, name: entry.name, controllerId: entry.controllerId, channels: entry.channels ?? null };
  }

  /** Alarm evaluation never blocks or breaks ingestion (the engine logs its own errors). */
  private async evaluateAlarms(entry: LiveEntry, state: ControllerState): Promise<void> {
    const ctx = this.alarmContext(entry);
    if (!ctx || !this.deps?.alarms) return;
    try { await this.deps.alarms.evaluate(ctx, state); } catch (e) { console.error('[Controllers] alarm evaluation error:', e); }
  }

  /**
   * Channel configuration changed (PUT /channels): refresh the cached rules and let the alarm
   * engine clear conditions whose rule was removed. Serialized with this controller's telemetry.
   */
  channelsUpdated(device: any): Promise<void> {
    const controllerId: string | undefined = device?.controller?.controllerId;
    if (!controllerId) return Promise.resolve();
    const channels = device.controller.channels ? JSON.parse(JSON.stringify(device.controller.channels)) : undefined;
    return this.enqueue(controllerId, async () => {
      const entry = this.live.get(controllerId);
      if (entry) entry.channels = channels;
      const owner = device.owner ? String(device.owner) : entry?.owner;
      if (!owner || !this.deps?.alarms) return;
      await this.deps.alarms.reconcile({ deviceId: String(device._id), owner, name: device.name, controllerId, channels: channels ?? null });
    }).catch((e) => console.error('[Controllers] channel refresh error:', e));
  }

  /**
   * Firmware v2 command acknowledgement. Matched strictly by command ID AND this controller's
   * device, so a controller can never acknowledge another controller's command (the broker ACL
   * already limits it to publishing controllers/{self}/ack). An ACK moves SENT → ACKNOWLEDGED
   * (still waiting for telemetry confirmation) or → REJECTED. It never produces CONFIRMED.
   */
  private async ingestAck(controllerId: string, payload: Buffer | string): Promise<void> {
    const entry = await this.getEntry(controllerId);
    if (!entry) return;
    const now = this.now();
    if (!this.admit(entry, now)) return;
    const parsed = parseCommandAck(payload);
    if (!parsed.ok) {
      await this.recordRejection(entry, parsed.reason, now);
      return;
    }
    const { commandId, accepted, code } = parsed.ack;
    const cmd: any = await ControllerCommand.findOne({ commandId, device: entry.deviceId });
    if (!cmd) {
      await this.recordRejection(entry, 'ack for unknown command', now);
      return;
    }
    // Only PENDING/SENT can be acknowledged. Duplicates and late ACKs (after TIMEOUT, CONFIRMED,
    // SUPERSEDED…) never change a resolved command.
    const update = accepted
      ? { $set: { status: 'ACKNOWLEDGED', ackedAt: new Date(now) } }
      : { $set: { status: 'REJECTED', ackedAt: new Date(now), resolvedAt: new Date(now), ...(code ? { rejectCode: code } : {}) } };
    const updated = await ControllerCommand.findOneAndUpdate(
      { _id: cmd._id, status: { $in: ['PENDING', 'SENT'] } }, update, { returnDocument: 'after' },
    );
    if (updated) this.emitTo(entry.deviceId, 'controllerCommandUpdate', { deviceId: entry.deviceId, command: publicCommand(updated) });
  }

  private async recordRejection(entry: LiveEntry, reason: string, now: number): Promise<void> {
    entry.pendingRejects += 1;
    if (entry.lastRejectWriteAt && now - entry.lastRejectWriteAt < REJECT_WRITE_GAP_MS) return;
    const count = entry.pendingRejects;
    entry.pendingRejects = 0;
    entry.lastRejectWriteAt = now;
    console.warn(`[Controllers] Rejected telemetry from ${entry.controllerId}: ${reason}`);
    await NetworkDevice.updateOne(
      { _id: entry.deviceId },
      {
        $inc: { 'controller.rejectedTelemetryCount': count },
        $set: { 'controller.lastRejectReason': reason.slice(0, 120), 'controller.lastRejectedAt': new Date(now) },
      }
    ).catch((e: unknown) => console.error('[Controllers] reject counter error:', e));
  }

  private async confirmCommands(entry: LiveEntry, state: ControllerState, now: number): Promise<void> {
    const open = await ControllerCommand.find({
      device: entry.deviceId,
      status: { $in: OPEN_COMMAND_STATUSES },
      createdAt: { $lte: new Date(now) },
    });
    for (const cmd of open as any[]) {
      if (!telemetryConfirmsCommand(cmd, state)) continue; // different value: keep waiting until timeout
      const updated = await ControllerCommand.findOneAndUpdate(
        { _id: cmd._id, status: { $in: OPEN_COMMAND_STATUSES } },
        { $set: { status: 'CONFIRMED', resolvedAt: new Date(now), observedValue: observedValue(cmd.channel, state) } },
        { returnDocument: 'after' }
      );
      if (updated) this.emitTo(entry.deviceId, 'controllerCommandUpdate', { deviceId: entry.deviceId, command: publicCommand(updated) });
    }
  }

  private async resolveOpenCommands(
    deviceId: string,
    status: 'FAILED' | 'CANCELLED' | 'TIMEOUT' | 'SUPERSEDED',
    reason?: CommandFailureReason,
    extraFilter: Record<string, unknown> = {}
  ): Promise<void> {
    const open = await ControllerCommand.find({ device: deviceId, status: { $in: OPEN_COMMAND_STATUSES }, ...extraFilter });
    for (const cmd of open as any[]) {
      const updated = await ControllerCommand.findOneAndUpdate(
        { _id: cmd._id, status: { $in: OPEN_COMMAND_STATUSES } },
        { $set: { status, resolvedAt: new Date(this.now()), ...(reason ? { failureReason: reason } : {}) } },
        { returnDocument: 'after' }
      );
      if (updated) this.emitTo(deviceId, 'controllerCommandUpdate', { deviceId, command: publicCommand(updated) });
    }
  }

  private async sampleHistory(entry: LiveEntry, state: ControllerState, rebooted: boolean, now: number): Promise<void> {
    const reason = historySampleReason({
      now, lastSampleAt: entry.lastSampleAt, lastSampledState: entry.lastSampledState, state, rebooted,
    });
    if (!reason) return;
    entry.lastSampleAt = now;
    entry.lastSampledState = state;
    await ControllerTelemetry.create({
      device: entry.deviceId, controllerId: entry.controllerId, ts: new Date(now),
      di: state.di, do: state.do, aiV: state.aiV, aoV: state.aoV, uptimeS: state.uptimeS, reason,
    }).catch((e: unknown) => console.error('[Controllers] history write error:', e));
  }

  private async persistSnapshot(entry: LiveEntry, state: ControllerState, rebooted: boolean, linkChanged: boolean, now: number): Promise<void> {
    // Bounded: link changes and reboots persist immediately; state changes at most once per
    // HISTORY_MIN_CHANGE_GAP_MS; otherwise once per SNAPSHOT_PERSIST_INTERVAL_MS.
    const sinceLast = entry.lastPersistAt === undefined ? Infinity : now - entry.lastPersistAt;
    const due =
      linkChanged || rebooted ||
      sinceLast >= SNAPSHOT_PERSIST_INTERVAL_MS ||
      (sinceLast >= HISTORY_MIN_CHANGE_GAP_MS && stateChanged(entry.lastPersistedState, state));
    if (!due) return;
    entry.lastPersistAt = now;
    entry.lastPersistedState = state;
    const set: Record<string, unknown> = {
      status: 'online',
      lastSeen: new Date(now),
      'controller.lastTelemetryAt': new Date(now),
      'controller.lastUptimeS': state.uptimeS,
      'controller.state': state,
    };
    if (entry.firmwareVersion) set['controller.firmwareVersion'] = entry.firmwareVersion;
    set['controller.protocolVersion'] = entry.protocolVersion ?? 1;
    if (rebooted) set['controller.lastRebootDetectedAt'] = new Date(now);
    await NetworkDevice.updateOne({ _id: entry.deviceId }, { $set: set })
      .catch((e: unknown) => console.error('[Controllers] snapshot write error:', e));
  }

  // ─── Status tracker & timeout sweep ──────────────────────────────────────────

  private emitStatus(entry: LiveEntry): void {
    this.emitTo(entry.deviceId, 'controllerStatus', {
      deviceId: entry.deviceId,
      linkState: entry.link,
      lastTelemetryAt: entry.lastTelemetryAt ? new Date(entry.lastTelemetryAt).toISOString() : null,
      brokerConnected: this.safeBrokerConnected(),
    });
  }

  private safeBrokerConnected(): boolean {
    try { return !!this.deps?.isBrokerConnected(); } catch { return false; }
  }

  async tick(): Promise<void> {
    if (!this.isActive()) return;   // standby (M-06): the active instance owns timeouts and link state
    const now = this.now();
    // Presence bookkeeping is isolated: a failure here never blocks link-state or command timeouts.
    await this.presenceTick(now).catch((e: unknown) => console.error('[Controllers] presence tick error:', e));
    const broker = this.safeBrokerConnected();
    const brokerChanged = broker !== this.lastBrokerConnected;
    this.lastBrokerConnected = broker;

    for (const entry of this.live.values()) {
      const link = this.linkOf(entry, entry.lastTelemetryAt, now);
      if (link === entry.link && !brokerChanged) continue;
      const wentOffline = link === 'offline' && entry.link !== 'offline';
      entry.link = link;
      this.emitStatus(entry);
      if (wentOffline) {
        await NetworkDevice.updateOne({ _id: entry.deviceId, status: 'online' }, { $set: { status: 'offline' } })
          .catch((e: unknown) => console.error('[Controllers] status write error:', e));
      }
    }

    const expired = await ControllerCommand.find({ status: { $in: OPEN_COMMAND_STATUSES }, expiresAt: { $lte: new Date(now) } });
    for (const cmd of expired as any[]) {
      const updated = await ControllerCommand.findOneAndUpdate(
        { _id: cmd._id, status: { $in: OPEN_COMMAND_STATUSES } },
        { $set: { status: 'TIMEOUT', resolvedAt: new Date(now) } },
        { returnDocument: 'after' }
      );
      if (updated) {
        const deviceId = String((updated as any).device);
        this.emitTo(deviceId, 'controllerCommandUpdate', { deviceId, command: publicCommand(updated) });
      }
    }
  }

  // ─── Snapshot for REST / socket join ─────────────────────────────────────────

  snapshot(device: any) {
    const c = device.controller ?? {};
    const entry = c.controllerId ? this.live.get(c.controllerId) : undefined;
    const now = this.now();
    const lastTelemetryAt = entry?.lastTelemetryAt ?? (c.lastTelemetryAt ? new Date(c.lastTelemetryAt).getTime() : undefined);
    const state = entry?.state ?? (c.state?.di ? c.state : undefined);
    const rebootedAt = entry?.rebootedAt ?? (c.lastRebootDetectedAt ? new Date(c.lastRebootDetectedAt).getTime() : undefined);
    return {
      deviceId: String(device._id),
      controllerId: c.controllerId,
      linkState: this.linkOf(entry, lastTelemetryAt, now),
      telemetryAgeMs: lastTelemetryAt !== undefined ? now - lastTelemetryAt : null,
      lastTelemetryAt: lastTelemetryAt !== undefined ? new Date(lastTelemetryAt).toISOString() : null,
      state: state ?? null,
      firmwareVersion: entry?.firmwareVersion ?? c.firmwareVersion ?? null,
      lastRebootDetectedAt: rebootedAt !== undefined ? new Date(rebootedAt).toISOString() : null,
      rejectedTelemetryCount: (c.rejectedTelemetryCount ?? 0) + (entry?.pendingRejects ?? 0),
      brokerConnected: this.safeBrokerConnected(),
      commandsEnabled: commandsEnabled(),
      /** Firmware wire protocol (1 = text commands without ACK, 2 = command IDs + ACK). */
      protocolVersion: entry?.protocolVersion ?? (typeof c.protocolVersion === 'number' ? c.protocolVersion : 1),
      /** Latest signal / operator / supply seen since this backend started; null = none reported. */
      cellular: entry?.cellular ? { ...entry.cellular } : null,
      presence: this.presenceSnapshot(device),
    };
  }

  // ─── MQTT connection presence (D3.3, local Aedes broker only) ────────────────

  /** True only while this process runs the Aedes broker the controllers connect to. */
  setPresenceSupported(supported: boolean): void {
    this.presenceSupported = supported;
  }

  isPresenceSupported(): boolean {
    return this.presenceSupported;
  }

  /** Public presence for a device document (REST and socket-join snapshots). */
  presenceSnapshot(device: any) {
    const c = device?.controller ?? {};
    const deviceId = String(device?._id ?? '');
    const entry = c.controllerId ? this.presence.get(c.controllerId) : undefined;
    return publicPresence(entry ?? (c.controllerId ? entryFromStored(c.controllerId, deviceId, c.presence) : undefined), this.presenceSupported, this.now());
  }

  /** Copy of the in-memory counters for refused logins of unknown / unattributed IDs. */
  unattributedAuthFailures(): UnattributedAuthFailureStats {
    return { ...this.unattributed, byReason: { ...this.unattributed.byReason } };
  }

  private async loadPresence(): Promise<void> {
    const docs = await NetworkDevice.find({ 'controller.controllerId': { $exists: true } }, { _id: 1, controller: 1 });
    const now = this.now();
    for (const d of docs as any[]) {
      const c = d.controller;
      if (!c?.controllerId) continue;
      // Local mode: the broker restarted with this process, so no stored session is still open.
      this.presence.load(c.controllerId, String(d._id), c.presence, this.presenceSupported, now);
    }
  }

  presenceAuthenticated(client: object, controllerId: string, deviceId?: string): void {
    if (!this.presenceSupported) return;
    if (deviceId) this.sessionDevice.set(client, deviceId);
    this.presence.authenticated(controllerId, client, this.now());
  }

  presenceClientReady(client: object, controllerId: string): void {
    if (!this.presenceSupported) return;
    const deviceId = this.sessionDevice.get(client) ?? this.presence.get(controllerId)?.deviceId ?? '';
    const change = this.presence.ready(controllerId, deviceId, client, this.now());
    const entry = this.presence.get(controllerId);
    if (entry && !entry.deviceId) {
      // Authenticated controllers always exist; resolve the device id if the verifier did not supply it.
      void NetworkDevice.findOne({ 'controller.controllerId': controllerId }, { _id: 1 })
        .then((doc: any) => { if (doc && !entry.deviceId) { entry.deviceId = String(doc._id); this.applyPresenceChange(entry, change); } })
        .catch(() => undefined);
      return;
    }
    if (entry) this.applyPresenceChange(entry, change);
  }

  presenceKeepaliveTimeout(client: object): void {
    if (this.presenceSupported) this.presence.keepaliveTimeout(client);
  }

  presenceClientError(client: object): void {
    if (this.presenceSupported) this.presence.clientError(client);
  }

  presenceClientClosed(client: object, cleanDisconnect: boolean): void {
    if (!this.presenceSupported) return;
    const change = this.presence.closed(client, cleanDisconnect, this.now());
    if (!change) return;
    const entry = this.presence.get(change.controllerId);
    if (entry) this.applyPresenceChange(entry, change);
  }

  /**
   * A controller-format login was refused. Known controllers get a presence update; unknown
   * IDs are only counted in memory (never written to the database). IDs not already in memory
   * are looked up at most PRESENCE_LOOKUPS_PER_MINUTE times per minute.
   */
  presenceAuthFailure(failure: ControllerAuthFailure): void {
    if (!this.presenceSupported) return;
    const { controllerId, reason } = failure;
    const known = this.presence.get(controllerId);
    const deviceId = failure.deviceId ?? known?.deviceId;
    if (deviceId) return this.recordKnownAuthFailure(controllerId, deviceId, reason);
    if (reason === 'unknown_controller') return this.countUnattributed(reason);

    const now = this.now();
    const blockedUntil = this.unknownUntil.get(controllerId);
    if (blockedUntil && blockedUntil > now) return this.countUnattributed(reason);
    if (now - this.lookupWindowStart > 60_000) { this.lookupWindowStart = now; this.lookupsInWindow = 0; }
    if (this.lookupsInWindow >= PRESENCE_LOOKUPS_PER_MINUTE) {
      this.unattributed.lookupsSkipped += 1;
      return this.countUnattributed(reason);
    }
    this.lookupsInWindow += 1;
    void NetworkDevice.findOne({ 'controller.controllerId': controllerId }, { _id: 1 })
      .then((doc: any) => {
        if (doc) return this.recordKnownAuthFailure(controllerId, String(doc._id), reason);
        this.unknownUntil.set(controllerId, this.now() + UNKNOWN_CACHE_MS);
        this.countUnattributed(reason);
      })
      .catch(() => this.countUnattributed(reason));
  }

  private countUnattributed(reason: AuthFailureReason): void {
    this.unattributed.total += 1;
    this.unattributed.byReason[reason] = (this.unattributed.byReason[reason] ?? 0) + 1;
  }

  private recordKnownAuthFailure(controllerId: string, deviceId: string, reason: AuthFailureReason): void {
    const change = this.presence.authFailure(controllerId, deviceId, reason, this.now());
    const entry = this.presence.get(controllerId);
    if (entry) this.applyPresenceChange(entry, change);
  }

  private applyPresenceChange(entry: PresenceEntry, change: PresenceChange): void {
    if (!entry.deviceId) return;
    const now = this.now();
    entry.io.dirty = true;
    void this.persistPresence(entry, now);
    if (change.emit === 'now') this.emitPresence(entry, now);
    else if (change.emit === 'throttled') {
      if (entry.io.lastEmitAt === undefined || now - entry.io.lastEmitAt >= PRESENCE_EMIT_MIN_GAP_MS) this.emitPresence(entry, now);
      else entry.io.emitPending = true;
    }
    if (change.events.length > 0) this.queuePresenceLog(entry, change.events, now);
  }

  private emitPresence(entry: PresenceEntry, now: number): void {
    entry.io.lastEmitAt = now;
    entry.io.emitPending = false;
    this.emitTo(entry.deviceId, 'controllerPresence', {
      deviceId: entry.deviceId,
      presence: publicPresence(entry, this.presenceSupported, now),
    });
  }

  /** At most one write per controller per PRESENCE_PERSIST_MIN_GAP_MS; later changes coalesce. */
  private async persistPresence(entry: PresenceEntry, now: number): Promise<void> {
    if (!entry.io.dirty || !entry.deviceId) return;
    if (entry.io.lastWriteAt !== undefined && now - entry.io.lastWriteAt < PRESENCE_PERSIST_MIN_GAP_MS) return;
    entry.io.dirty = false;
    entry.io.lastWriteAt = now;
    await NetworkDevice.updateOne(
      { _id: entry.deviceId, 'controller.controllerId': entry.controllerId },
      { $set: { 'controller.presence': toStored(entry) } }
    ).catch((e: unknown) => console.error('[Controllers] presence write error:', e));
  }

  /** At most one activity-log entry per controller per PRESENCE_LOG_MIN_GAP_MS; the rest are summarized. */
  private queuePresenceLog(entry: PresenceEntry, events: PresenceEvent[], now: number): void {
    const io = entry.io;
    const pendingEmpty = Object.keys(io.pendingLog).length === 0;
    if (pendingEmpty && (io.lastLogAt === undefined || now - io.lastLogAt >= PRESENCE_LOG_MIN_GAP_MS)) {
      io.lastLogAt = now;
      const counts: Partial<Record<PresenceEvent, number>> = {};
      for (const ev of events) counts[ev] = (counts[ev] ?? 0) + 1;
      void this.writePresenceLog(entry, counts, false);
      return;
    }
    for (const ev of events) io.pendingLog[ev] = (io.pendingLog[ev] ?? 0) + 1;
  }

  private flushPresenceLog(entry: PresenceEntry, now: number): void {
    const io = entry.io;
    if (Object.keys(io.pendingLog).length === 0) return;
    if (io.lastLogAt !== undefined && now - io.lastLogAt < PRESENCE_LOG_MIN_GAP_MS) return;
    const counts = io.pendingLog;
    io.pendingLog = {};
    io.lastLogAt = now;
    void this.writePresenceLog(entry, counts, true);
  }

  private async writePresenceLog(entry: PresenceEntry, counts: Partial<Record<PresenceEvent, number>>, summary: boolean): Promise<void> {
    const action = PRESENCE_LOG_ACTIONS.find(([ev]) => (counts[ev] ?? 0) > 0)?.[1];
    if (!action) return;
    try {
      const device: any = await NetworkDevice.findOne({ _id: entry.deviceId }, { _id: 1, name: 1, owner: 1 });
      if (!device?.owner) return;
      await ActivityLog.create({
        user: device.owner,
        userName: 'System (MQTT broker)',
        userEmail: 'system',
        userRole: 'system',
        action,
        module: 'controllers',
        target: device.name,
        targetId: entry.deviceId,
        // Categories and counts only: no passwords, hashes, tokens or IP addresses.
        details: {
          controllerId: entry.controllerId,
          counts,
          ...(summary ? { summary: true, windowMs: PRESENCE_LOG_MIN_GAP_MS } : {}),
          ...(entry.lastDisconnectReason && (counts.disconnected || counts.takeover) ? { disconnectReason: entry.lastDisconnectReason } : {}),
          ...(entry.lastAuthFailureReason && counts.auth_failure ? { authFailureReason: entry.lastAuthFailureReason } : {}),
          ...(entry.flapping ? { flapping: true } : {}),
        },
        timestamp: new Date(this.now()),
      });
    } catch (e) {
      console.error('[Controllers] presence activity log error:', e);
    }
  }

  private async presenceTick(now: number): Promise<void> {
    if (!this.presenceSupported) return;
    for (const change of this.presence.sweep(now)) {
      const entry = this.presence.get(change.controllerId);
      if (entry) this.applyPresenceChange(entry, change);
    }
    for (const entry of this.presence.values()) {
      if (!entry.deviceId) continue;
      if (entry.io.emitPending && (entry.io.lastEmitAt === undefined || now - entry.io.lastEmitAt >= PRESENCE_EMIT_MIN_GAP_MS)) {
        this.emitPresence(entry, now);
      }
      this.flushPresenceLog(entry, now);
      await this.persistPresence(entry, now);
    }
  }

  // ─── Commands ────────────────────────────────────────────────────────────────

  async issueCommand(params: {
    device: any;
    issuedBy: string;
    channel: unknown;
    value: unknown;
    clientRequestId: unknown;
  }): Promise<{ command: ReturnType<typeof publicCommand>; duplicate: boolean }> {
    // Safety gate FIRST — nothing below may run (and nothing is published) when disabled.
    if (!commandsEnabled()) {
      throw new ControllerServiceError(503, 'COMMANDS_DISABLED', 'Controller commands are disabled on this server');
    }
    // Standby instance (M-06): no live state here, and only the active instance may publish.
    if (!this.isActive()) {
      throw new ControllerServiceError(503, 'CONTROLLER_STANDBY', 'This backend instance is on standby for 4G controllers; retry shortly');
    }
    const validated = validateCommand({ channel: params.channel, value: params.value }, effectiveIo(params.device?.controller));
    if (!validated.ok) throw new ControllerServiceError(400, validated.code ?? 'INVALID_COMMAND', validated.error);
    if (typeof params.clientRequestId !== 'string' || !CLIENT_REQUEST_ID_REGEX.test(params.clientRequestId)) {
      throw new ControllerServiceError(400, 'INVALID_REQUEST_ID', 'clientRequestId must be 8–64 characters [A-Za-z0-9-]');
    }
    const device = params.device;
    const controllerId: string = device.controller.controllerId;
    const deviceId = String(device._id);
    const clientRequestId = params.clientRequestId;
    const cmd = validated.command;

    return this.enqueue(controllerId, async () => {
      // Idempotency: a retried request never creates (or publishes) a second command.
      const existing = await ControllerCommand.findOne({ device: deviceId, clientRequestId });
      if (existing) return { command: publicCommand(existing), duplicate: true };

      const now = this.now();
      const entry = this.live.get(controllerId);
      const lastTelemetryAt = entry?.lastTelemetryAt
        ?? (device.controller.lastTelemetryAt ? new Date(device.controller.lastTelemetryAt).getTime() : undefined);
      if (this.linkOf(entry, lastTelemetryAt, now) !== 'live') {
        throw new ControllerServiceError(409, 'CONTROLLER_NOT_LIVE', 'Controller is not live; commands require telemetry within the last 6 seconds');
      }

      // Interlocks & permissives (Phase 2C): mandatory, evaluated on fresh live state only.
      if (cmd.kind === 'digital') {
        const hits = await this.interlockHits(device, entry, cmd.channel, cmd.requestedValue === 1, now);
        if (hits.length) {
          throw new ControllerServiceError(
            409, 'INTERLOCK_BLOCKED',
            `${cmd.channel} ${cmd.requestedValue === 1 ? 'ON' : 'OFF'} blocked by ${hits.length === 1 ? 'an interlock' : `${hits.length} interlocks`}: ${hits.map((h) => h.reason).join('; ')}`,
            { interlocks: hits },
          );
        }
      }

      // Payload format follows the firmware's reported protocol: v1 prototype text, v2 JSON with ID.
      const commandId = crypto.randomUUID();
      const protocolVersion = entry?.protocolVersion
        ?? (typeof device.controller.protocolVersion === 'number' ? device.controller.protocolVersion : 1);
      const payload = buildCommandPayload(cmd, commandId, protocolVersion);
      const base = {
        commandId,
        protocolVersion,
        device: deviceId,
        controllerId,
        owner: device.owner,
        issuedBy: params.issuedBy,
        clientRequestId,
        channel: cmd.channel,
        kind: cmd.kind,
        requestedValue: cmd.requestedValue,
        expectedValue: cmd.expectedValue,
        payload,
        noChangeExpected: entry?.state ? telemetryConfirmsCommand(cmd, entry.state) : false,
        expiresAt: new Date(now + COMMAND_TIMEOUT_MS),
      };

      if (!this.safeBrokerConnected()) {
        const failed = await ControllerCommand.create({
          ...base, status: 'FAILED', failureReason: 'broker_disconnected', resolvedAt: new Date(now),
        });
        this.emitTo(deviceId, 'controllerCommandUpdate', { deviceId, command: publicCommand(failed) });
        throw new ControllerServiceError(503, 'BROKER_DISCONNECTED', 'Backend is not connected to the MQTT broker; command was not sent');
      }

      // One open command per channel: a newer request supersedes the older one.
      await this.resolveOpenCommands(deviceId, 'SUPERSEDED', undefined, { channel: cmd.channel });

      const created = await ControllerCommand.create({ ...base, status: 'PENDING' });
      this.emitTo(deviceId, 'controllerCommandUpdate', { deviceId, command: publicCommand(created) });

      let result: any = created;
      try {
        await this.d.publish(commandTopic(controllerId), payload);
        result = (await ControllerCommand.findOneAndUpdate(
          { _id: created._id, status: 'PENDING' },
          { $set: { status: 'SENT', sentAt: new Date(this.now()) } },
          { returnDocument: 'after' }
        )) ?? (await ControllerCommand.findOne({ _id: created._id })) ?? created;
      } catch {
        result = (await ControllerCommand.findOneAndUpdate(
          { _id: created._id, status: 'PENDING' },
          { $set: { status: 'FAILED', failureReason: 'publish_failed', resolvedAt: new Date(this.now()) } },
          { returnDocument: 'after' }
        )) ?? created;
      }
      this.emitTo(deviceId, 'controllerCommandUpdate', { deviceId, command: publicCommand(result) });
      return { command: publicCommand(result), duplicate: false };
    });
  }

  /**
   * Interlocks that block this DO request. Uses only the in-memory telemetry state, and only while
   * it is fresh (≤ LIVE window); otherwise sensor rules fail safe. Rules come from the device
   * document loaded for this request (never cached), so an edit applies to the next command.
   */
  private async interlockHits(device: any, entry: LiveEntry | undefined, channel: string, turnOn: boolean, now: number): Promise<InterlockHit[]> {
    const rules = normalizeRules(device.controller?.interlocks);
    if (!rules.length) return [];
    const fresh = entry?.state && this.linkOf(entry, entry.lastTelemetryAt, now) === 'live' ? entry.state : null;
    let critical: boolean | null = false;
    if (needsAlarmState(rules)) {
      try {
        critical = !!(await Alarm.findOne({
          sourceType: 'controller', sourceId: String(device._id), open: true, active: true, severity: 'CRITICAL',
        }));
      } catch (e) {
        console.error('[Controllers] interlock alarm lookup failed (blocking fail-safe):', e);
        critical = null;
      }
    }
    return evaluateInterlocks(rules, channel, turnOn, {
      state: fresh, channels: device.controller?.channels ?? null, hasActiveCriticalAlarm: critical,
    });
  }

  /**
   * Close the controller's current broker session (local Aedes only), e.g. after its credentials
   * were revoked by Reset Provisioning. A reconnect then needs the NEW password, so the closed
   * session cannot resume. Returns whether a live session was closed.
   */
  disconnectSession(controllerId: string): boolean {
    const client: any = this.presence.get(controllerId)?.current?.client;
    if (!client || typeof client.close !== 'function') return false;
    try { client.close(); return true; } catch (err) {
      console.error('[Controllers] could not close controller session:', err);
      return false;
    }
  }

  /** Cancel open commands for a device being deleted. */
  /**
   * After the device document is deleted: cancel open commands, drop live state, and close the
   * controller's current broker session (local Aedes only — elsewhere presence is not tracked).
   * The session object is taken before forget() so its close is not recorded as a disconnect.
   * Reconnects are refused because the credential hash was deleted with the document.
   */
  async cancelForDeletedDevice(deviceId: string, controllerId: string): Promise<{ sessionClosed: boolean }> {
    await this.resolveOpenCommands(deviceId, 'CANCELLED', 'device_deleted');
    const client: any = this.presence.get(controllerId)?.current?.client;
    this.forget(controllerId);
    let sessionClosed = false;
    if (client && typeof client.close === 'function') {
      try { client.close(); sessionClosed = true; } catch (err) { console.error('[Controllers] could not close deleted controller session:', err); }
    }
    return { sessionClosed };
  }
}

export const controllerService = new ControllerService();
