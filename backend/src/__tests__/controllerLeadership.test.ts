/**
 * Audit M-06: 4G controller runtime coordination and restart recovery.
 *  - A standby instance ingests nothing, runs no tick work and refuses commands (nothing published).
 *  - Taking over reloads live state from MongoDB; a restarted process times out commands the
 *    previous one left open.
 *  - The leader lock is used only with an external broker and Redis.
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import { NetworkDevice } from '../models/NetworkDevice';
import { ControllerCommand } from '../models/ControllerCommand';
import { ControllerTelemetry } from '../models/ControllerTelemetry';
import { ControllerService, ControllerServiceError } from '../services/controllerService';
import { COMMAND_TIMEOUT_MS, stateTopic } from '../services/controllerProtocol';
import {
  CONTROLLER_LEADER_KEY, controllerDeploymentSummary, controllerLockBackend, createControllerLeader, syncControllerLeadership,
} from '../services/controllerLeadership';
import type { LockBackend } from '../services/redis';
import { memoryCollection, installStubs, seed, MemoryCollection } from './helpers/memoryModel';

const ID = 'c4g-00112233445566dd';
const OWNER = new mongoose.Types.ObjectId();

let devices: MemoryCollection, commands: MemoryCollection, history: MemoryCollection;
let restores: Array<() => void> = [];
let published: Array<{ topic: string }>;
let emitted: Array<{ event: string; data: any }>;
let active: boolean;
let device: any;
let offset = 0;
const now = () => Date.now() + offset;

const telemetry = () => JSON.stringify({ di: [0, 0, 0, 0], do: [0, 0, 0, 0], ai_v: [1, 2], ao_v: [0, 0], uptime_s: 100 });

function makeService(isActive: () => boolean = () => active): ControllerService {
  const svc = new ControllerService();
  svc.init({
    now,
    isActive,
    isBrokerConnected: () => true,
    emit: (_room, event, data) => emitted.push({ event, data }),
    publish: async (topic) => { published.push({ topic }); },
  });
  return svc;
}
const issue = (svc: ControllerService, rid = 'req-00000001') =>
  svc.issueCommand({ device, issuedBy: String(OWNER), channel: 'DO1', value: 1, clientRequestId: rid });
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const saved = console.log; console.log = () => undefined;
  try { return await fn(); } finally { console.log = saved; }
};

let svcs: ControllerService[] = [];
beforeEach(async () => {
  devices = memoryCollection([['controller.controllerId']]);
  commands = memoryCollection([['commandId'], ['device', 'clientRequestId']]);
  history = memoryCollection();
  restores = [installStubs(NetworkDevice, devices), installStubs(ControllerCommand, commands), installStubs(ControllerTelemetry, history)];
  published = []; emitted = []; active = true; offset = 0; svcs = [];
  process.env.CONTROLLER_COMMANDS_ENABLED = 'true';
  device = await seed(devices, {
    owner: OWNER, name: 'Bench', protocol: 'gsm', status: 'provisioning',
    controller: { controllerId: ID, model: 'io-4di4do-2ai2ao', credentialsIssuedAt: new Date(), rejectedTelemetryCount: 0 },
  });
});
afterEach(() => {
  svcs.forEach((s) => s.reset());
  restores.forEach((r) => r());
  delete process.env.CONTROLLER_COMMANDS_ENABLED;
});
const svcOf = (f?: () => boolean) => { const s = makeService(f); svcs.push(s); return s; };

describe('standby instance', () => {
  test('drops telemetry: no emit, no status write, no history', async () => {
    active = false;
    const svc = svcOf();
    await svc.handleMessage(stateTopic(ID), Buffer.from(telemetry()));
    assert.equal(emitted.length, 0);
    assert.equal(devices.docs[0].status, 'provisioning');
    assert.equal(history.docs.length, 0);
  });

  test('refuses commands with 503 CONTROLLER_STANDBY and publishes nothing', async () => {
    const svc = svcOf();
    await svc.handleMessage(stateTopic(ID), Buffer.from(telemetry()));   // live while active
    active = false;
    await assert.rejects(issue(svc), (e: any) => e instanceof ControllerServiceError && e.status === 503 && e.code === 'CONTROLLER_STANDBY');
    assert.equal(published.length, 0);
    assert.equal(commands.docs.length, 0, 'no command record either');
  });

  test('tick does nothing on standby (no timeouts, no offline writes)', async () => {
    const svc = svcOf();
    await svc.handleMessage(stateTopic(ID), Buffer.from(telemetry()));
    await issue(svc);
    active = false;
    offset += COMMAND_TIMEOUT_MS + 60_000;
    emitted = [];
    await svc.tick();
    assert.equal(commands.docs[0].status, 'SENT', 'the active instance times it out, not this one');
    assert.equal(devices.docs[0].status, 'online');
    assert.equal(emitted.length, 0);
  });

  test('a throwing isActive check counts as standby (fail safe)', async () => {
    const svc = svcOf(() => { throw new Error('lock check failed'); });
    assert.equal(svc.isActive(), false);
    await assert.rejects(issue(svc), (e: any) => e.code === 'CONTROLLER_STANDBY');
  });

  test('no isActive dependency = single instance, always active', () => {
    const svc = new ControllerService();
    svc.init({ isBrokerConnected: () => true, emit: () => undefined, publish: async () => undefined });
    assert.equal(svc.isActive(), true);
  });
});

describe('restart recovery and takeover', () => {
  test('a new process restores the live map from the MongoDB snapshot (commands accepted while fresh)', async () => {
    const first = svcOf();
    await first.handleMessage(stateTopic(ID), Buffer.from(telemetry()));
    assert.equal(devices.docs[0].status, 'online');
    // "Restart": a new service instance, same database.
    const second = svcOf();
    await quiet(() => second.restoreLiveState());
    assert.equal(second.snapshot(devices.docs[0]).linkState, 'live');
    const { command } = await issue(second);
    assert.equal(command.status, 'SENT');
  });

  test('commands left open by the previous process time out on the new one (never replayed)', async () => {
    const first = svcOf();
    await first.handleMessage(stateTopic(ID), Buffer.from(telemetry()));
    await issue(first);
    first.reset();                                   // the old process is gone
    published = [];
    const second = svcOf();
    await quiet(() => second.restoreLiveState());
    offset += COMMAND_TIMEOUT_MS + 1;
    await second.tick();
    assert.equal(commands.docs[0].status, 'TIMEOUT');
    assert.equal(published.length, 0, 'nothing re-published');
    assert.ok(emitted.some((e) => e.event === 'controllerCommandUpdate' && e.data.command.status === 'TIMEOUT'));
  });

  test('resumeAsLeader reloads from MongoDB; standDown forgets live state', async () => {
    const svc = svcOf();
    await svc.handleMessage(stateTopic(ID), Buffer.from(telemetry()));
    await quiet(async () => svc.standDown());
    assert.equal(svc.snapshot(devices.docs[0]).state?.di?.length, 4, 'snapshot falls back to the stored state');
    await quiet(() => svc.resumeAsLeader());
    assert.equal(svc.snapshot(devices.docs[0]).linkState, 'live');
  });

  test('restoreLiveState on standby does not correct stored status (only the active instance writes)', async () => {
    devices.docs[0].status = 'online';
    devices.docs[0].controller.lastTelemetryAt = new Date(now() - 10 * 60_000);
    active = false;
    const svc = svcOf();
    await svc.restoreLiveState();
    assert.equal(devices.docs[0].status, 'online');
    active = true;
    await svc.restoreLiveState();
    assert.equal(devices.docs[0].status, 'offline');
  });
});

describe('leader lock wiring', () => {
  function fakeRedis(): { backend: LockBackend; owner: () => string | null; drop: () => void } {
    let owner: string | null = null;
    return {
      owner: () => owner,
      drop: () => { owner = null; },
      backend: {
        setNx: async (_k, v) => (owner === null ? ((owner = v), true) : false),
        renew: async (_k, v) => owner === v,
        release: async (_k, v) => { if (owner === v) owner = null; },
      },
    };
  }

  test('local broker never uses the lock (each instance has its own Aedes)', () => {
    const r = fakeRedis();
    assert.equal(controllerLockBackend('local', () => r.backend), null);
    assert.equal(controllerLockBackend('cloud', () => r.backend), r.backend);
    assert.equal(controllerLockBackend('aws', () => null), null);
  });

  test('two instances on an external broker: one active; the standby takes over and reloads when the leader stops', async () => {
    const r = fakeRedis();
    const lockA = createControllerLeader('cloud', () => r.backend);
    const lockB = createControllerLeader('cloud', () => r.backend);
    const calls: string[] = [];
    const target = (name: string) => ({
      resumeAsLeader: async () => { calls.push(`${name}:resume`); },
      standDown: () => { calls.push(`${name}:standDown`); },
    });
    await quiet(async () => {
      assert.equal(await syncControllerLeadership(lockA, target('A')), true);
      assert.equal(await syncControllerLeadership(lockB, target('B')), false);
      assert.equal(await syncControllerLeadership(lockA, target('A')), true, 'renewed, no change');
      r.drop();                                       // A's lock expired (process died)
      assert.equal(await syncControllerLeadership(lockB, target('B')), true);
      assert.equal(await syncControllerLeadership(lockA, target('A')), false);
    });
    assert.deepEqual(calls, ['A:resume', 'B:resume', 'A:standDown']);
  });

  test('without Redis the instance is always active', async () => {
    const lock = createControllerLeader('cloud', () => null);
    assert.equal(await lock.check(), true);
    assert.equal(CONTROLLER_LEADER_KEY, 'spaceiot:leader:controllers');
  });

  test('deployment summary states the mode plainly', () => {
    assert.match(controllerDeploymentSummary('local', true, true), /ONE backend instance/);
    assert.match(controllerDeploymentSummary('cloud', false, true), /set REDIS_URL for failover/);
    assert.match(controllerDeploymentSummary('cloud', true, true), /ACTIVE/);
    assert.match(controllerDeploymentSummary('cloud', true, false), /STANDBY/);
  });

  test('server.ts gates the controller service with the leader lock and releases it on shutdown', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server.ts'), 'utf8').replace(/\r\n/g, '\n');
    assert.match(src, /isActive: \(\) => controllerLeader\.isHeld/);
    assert.match(src, /await controllerLeader\.check\(\);\s*try \{\s*await controllerService\.start\(\)/);
    assert.match(src, /syncControllerLeadership\(controllerLeader, controllerService\)/);
    assert.match(src, /await controllerLeader\.release\(\)/);
  });
});
