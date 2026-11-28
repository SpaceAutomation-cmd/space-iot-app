/**
 * 4G controller runtime: telemetry ingestion, live state, command lifecycle, timeouts,
 * history sampling and room-scoped Socket.io emits.
 *
 * SINGLE BACKEND INSTANCE ONLY. Live state, per-controller processing queues and the
 * status tracker are held in this process's memory, and Socket.io rooms are local to this
 * process. Running more than one backend instance is NOT supported: telemetry, command
 * confirmation and room emits would split across instances. Horizontal scaling would need
 * shared state (e.g. Redis), a Socket.io adapter (@socket.io/redis-adapter) and a single
 * designated MQTT subscriber or broker shared subscriptions.
 *
 * Safety properties:
 *   - Commands are refused unless CONTROLLER_COMMANDS_ENABLED === 'true' (default: off).
 *   - Commands are refused unless the controller is live (telemetry <= 6 s old).
 *   - Commands are published once, at QoS 0, and never re-published or replayed. A lost
 *     command surfaces as TIMEOUT, never as a late physical action.
 *   - CONFIRMED is set only when later telemetry reports the requested state.
 */
import crypto from 'crypto';
import { NetworkDevice } from '../models/NetworkDevice';
import { ControllerCommand, IControllerCommand, OPEN_COMMAND_STATUSES, CommandFailureReason } from '../models/ControllerCommand';
import { ControllerTelemetry } from '../models/ControllerTelemetry';
import {
  ControllerLinkState, ControllerState,
  COMMAND_TIMEOUT_MS, SNAPSHOT_PERSIST_INTERVAL_MS, HISTORY_MIN_CHANGE_GAP_MS,
  commandTopic, computeLinkState, controllerRoom, detectReboot, genericStatusFor,
  historySampleReason, observedValue, parseControllerTopic, parseTelemetry, stateChanged,
  telemetryConfirmsCommand, validateCommand,
} from './controllerProtocol';

export const commandsEnabled = (): boolean => process.env.CONTROLLER_COMMANDS_ENABLED === 'true';

export interface ControllerServiceDeps {
  /** Publish a command payload. Must reject if it could not be handed to the broker. */
  publish: (topic: string, payload: string) => Promise<void>;
  /** Whether the backend's own MQTT client is currently connected to the broker. */
  isBrokerConnected: () => boolean;
  /** Emit to a Socket.io room (never a global broadcast). */
  emit: (room: string, event: string, data: unknown) => void;
  now?: () => number;
}

export class ControllerServiceError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
    this.name = 'ControllerServiceError';
  }
}

interface LiveEntry {
  deviceId: string;
  controllerId: string;
  lastTelemetryAt?: number;
  lastUptimeS?: number;
  state?: ControllerState;
  firmwareVersion?: string;
  rebootedAt?: number;
  link: ControllerLinkState;
  lastSampleAt?: number;
  lastSampledState?: ControllerState;
  lastPersistAt?: number;
  lastPersistedState?: ControllerState;
  pendingRejects: number;
  lastRejectWriteAt?: number;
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
    createdAt: c.createdAt,
    sentAt: c.sentAt,
    resolvedAt: c.resolvedAt,
    expiresAt: c.expiresAt,
  };
}

export class ControllerService {
  private deps: ControllerServiceDeps | null = null;
  private live = new Map<string, LiveEntry>();
  private unknownUntil = new Map<string, number>();
  private queues = new Map<string, Promise<unknown>>();
  private lastBrokerConnected: boolean | undefined;
  private timer: NodeJS.Timeout | null = null;
  private lastUnknownLogAt = 0;

  init(deps: ControllerServiceDeps): void {
    this.deps = deps;
  }

  /** Load controllers that were online before a restart so the tracker can expire them. */
  async start(): Promise<void> {
    const docs = await NetworkDevice.find(
      { 'controller.controllerId': { $exists: true }, status: 'online' },
      { _id: 1, controller: 1 }
    );
    for (const d of docs as any[]) {
      const c = d.controller;
      if (!c?.controllerId) continue;
      this.live.set(c.controllerId, this.entryFromDoc(d));
    }
    if (!this.timer) {
      this.timer = setInterval(() => { this.tick().catch((e) => console.error('[Controllers] tick error:', e)); }, TICK_MS);
      this.timer.unref?.();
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
      lastTelemetryAt,
      lastUptimeS: c.lastUptimeS,
      state: c.state?.di ? { di: [...c.state.di], do: [...c.state.do], aiV: [...c.state.aiV], aoV: [...c.state.aoV], uptimeS: c.state.uptimeS } : undefined,
      firmwareVersion: c.firmwareVersion,
      rebootedAt: c.lastRebootDetectedAt ? new Date(c.lastRebootDetectedAt).getTime() : undefined,
      link: computeLinkState(lastTelemetryAt, this.now()),
      lastPersistAt: lastTelemetryAt,
      lastPersistedState: c.state?.di ? c.state : undefined,
      pendingRejects: 0,
    };
  }

  private async getEntry(controllerId: string): Promise<LiveEntry | null> {
    const cached = this.live.get(controllerId);
    if (cached) return cached;
    const blockedUntil = this.unknownUntil.get(controllerId);
    if (blockedUntil && blockedUntil > this.now()) return null;
    const doc = await NetworkDevice.findOne({ 'controller.controllerId': controllerId }, { _id: 1, controller: 1 });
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
    this.unknownUntil.set(controllerId, this.now() + UNKNOWN_CACHE_MS);
  }

  // ─── MQTT ingestion ──────────────────────────────────────────────────────────

  /** Entry point from the shared MQTT router. Only controllers/{id}/state is processed. */
  handleMessage(topic: string, payload: Buffer | string): Promise<void> {
    const parsed = parseControllerTopic(topic);
    if (!parsed || parsed.kind !== 'state') return Promise.resolve();
    return this.enqueue(parsed.controllerId, () => this.ingest(parsed.controllerId, payload));
  }

  private async ingest(controllerId: string, payload: Buffer | string): Promise<void> {
    const entry = await this.getEntry(controllerId);
    if (!entry) return;
    const now = this.now();

    const parsed = parseTelemetry(payload);
    if (!parsed.ok) {
      await this.recordRejection(entry, parsed.reason, now);
      return;
    }
    const t = parsed.telemetry;
    const state: ControllerState = { di: t.di, do: t.do, aiV: t.aiV, aoV: t.aoV, uptimeS: t.uptimeS };
    const rebooted = detectReboot(entry.lastUptimeS, t.uptimeS);
    const prevLink = computeLinkState(entry.lastTelemetryAt, now);

    entry.lastTelemetryAt = now;
    entry.lastUptimeS = t.uptimeS;
    entry.state = state;
    entry.link = 'live';
    if (t.firmwareVersion) entry.firmwareVersion = t.firmwareVersion;
    if (rebooted) entry.rebootedAt = now;

    this.emitTo(entry.deviceId, 'controllerTelemetry', {
      deviceId: entry.deviceId,
      receivedAt: new Date(now).toISOString(),
      state,
      rebooted,
      ...(t.firmwareVersion ? { firmwareVersion: t.firmwareVersion } : {}),
      ...(t.rssiDbm !== undefined ? { rssiDbm: t.rssiDbm } : {}),
      ...(t.csq !== undefined ? { csq: t.csq } : {}),
    });
    if (prevLink !== 'live') this.emitStatus(entry);

    if (rebooted) {
      // Outputs were reset by the reboot; open commands can no longer be correlated. No replay.
      await this.resolveOpenCommands(entry.deviceId, 'FAILED', 'controller_rebooted');
    } else {
      await this.confirmCommands(entry, state, now);
    }

    await this.sampleHistory(entry, state, rebooted, now);
    await this.persistSnapshot(entry, state, rebooted, prevLink !== 'live', now);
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
        { new: true }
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
        { new: true }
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
    const now = this.now();
    const broker = this.safeBrokerConnected();
    const brokerChanged = broker !== this.lastBrokerConnected;
    this.lastBrokerConnected = broker;

    for (const entry of this.live.values()) {
      const link = computeLinkState(entry.lastTelemetryAt, now);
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
        { new: true }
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
      linkState: computeLinkState(lastTelemetryAt, now),
      telemetryAgeMs: lastTelemetryAt !== undefined ? now - lastTelemetryAt : null,
      lastTelemetryAt: lastTelemetryAt !== undefined ? new Date(lastTelemetryAt).toISOString() : null,
      state: state ?? null,
      firmwareVersion: entry?.firmwareVersion ?? c.firmwareVersion ?? null,
      lastRebootDetectedAt: rebootedAt !== undefined ? new Date(rebootedAt).toISOString() : null,
      rejectedTelemetryCount: (c.rejectedTelemetryCount ?? 0) + (entry?.pendingRejects ?? 0),
      brokerConnected: this.safeBrokerConnected(),
      commandsEnabled: commandsEnabled(),
    };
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
    const validated = validateCommand({ channel: params.channel, value: params.value });
    if (!validated.ok) throw new ControllerServiceError(400, 'INVALID_COMMAND', validated.error);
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
      if (computeLinkState(lastTelemetryAt, now) !== 'live') {
        throw new ControllerServiceError(409, 'CONTROLLER_NOT_LIVE', 'Controller is not live; commands require telemetry within the last 6 seconds');
      }

      const base = {
        commandId: crypto.randomUUID(),
        device: deviceId,
        controllerId,
        owner: device.owner,
        issuedBy: params.issuedBy,
        clientRequestId,
        channel: cmd.channel,
        kind: cmd.kind,
        requestedValue: cmd.requestedValue,
        expectedValue: cmd.expectedValue,
        payload: cmd.payload,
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
        await this.d.publish(commandTopic(controllerId), cmd.payload);
        result = (await ControllerCommand.findOneAndUpdate(
          { _id: created._id, status: 'PENDING' },
          { $set: { status: 'SENT', sentAt: new Date(this.now()) } },
          { new: true }
        )) ?? (await ControllerCommand.findOne({ _id: created._id })) ?? created;
      } catch {
        result = (await ControllerCommand.findOneAndUpdate(
          { _id: created._id, status: 'PENDING' },
          { $set: { status: 'FAILED', failureReason: 'publish_failed', resolvedAt: new Date(this.now()) } },
          { new: true }
        )) ?? created;
      }
      this.emitTo(deviceId, 'controllerCommandUpdate', { deviceId, command: publicCommand(result) });
      return { command: publicCommand(result), duplicate: false };
    });
  }

  /** Cancel open commands for a device being deleted. */
  async cancelForDeletedDevice(deviceId: string, controllerId: string): Promise<void> {
    await this.resolveOpenCommands(deviceId, 'CANCELLED', 'device_deleted');
    this.forget(controllerId);
  }
}

export const controllerService = new ControllerService();
