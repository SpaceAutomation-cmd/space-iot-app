/**
 * Which backend instance owns the 4G controller runtime (audit M-06).
 *
 * services/controllerService.ts keeps live state, per-controller queues and timers in process
 * memory. Two instances processing the same controller would double every status write, emit and
 * command timeout, and could publish conflicting commands. So exactly one instance is active:
 *
 *   - MQTT_MODE=aws / cloud with REDIS_URL: a Redis leader lock (SET NX PX, renewed every
 *     CONTROLLER_LEADER_RENEW_MS). Every instance subscribes to the external broker; only the
 *     holder ingests, times out commands and accepts commands. Standbys answer 503
 *     CONTROLLER_STANDBY. If the holder dies, another takes over within CONTROLLER_LEADER_TTL_MS
 *     and reloads live state from MongoDB (ControllerService.resumeAsLeader).
 *   - MQTT_MODE=local, or no Redis: always active. Controllers connect to this process's own
 *     Aedes broker, so only this process can serve them (run one instance).
 */
import { LeaderLock, getRedis, redisLockBackend, type LockBackend } from './redis';

export const CONTROLLER_LEADER_KEY = 'spaceiot:leader:controllers';
export const CONTROLLER_LEADER_TTL_MS = 30_000;
export const CONTROLLER_LEADER_RENEW_MS = 10_000;

/** The lock backend for this MQTT mode: none (always leader) for the local broker or without Redis. */
export function controllerLockBackend(mqttMode: string, redis: () => LockBackend | null): LockBackend | null {
  if (mqttMode === 'local') return null;
  return redis();
}

export function createControllerLeader(mqttMode: string, redis: () => LockBackend | null = () => {
  const c = getRedis();
  return c ? redisLockBackend(c) : null;
}): LeaderLock {
  return new LeaderLock(CONTROLLER_LEADER_KEY, CONTROLLER_LEADER_TTL_MS, () => controllerLockBackend(mqttMode, redis));
}

/** The part of ControllerService a leadership change drives. */
export interface LeadershipTarget {
  resumeAsLeader(): Promise<void>;
  standDown(): void;
}

/**
 * Acquire or renew, then tell the service about a change: gained → reload from MongoDB,
 * lost → forget live state. Never throws. Returns whether this instance is active.
 */
export async function syncControllerLeadership(lock: LeaderLock, service: LeadershipTarget): Promise<boolean> {
  const was = lock.isHeld;
  const held = await lock.check();
  try {
    if (held && !was) await service.resumeAsLeader();
    else if (!held && was) service.standDown();
  } catch (err) {
    console.error('[Controllers] leadership change error:', err);
  }
  return held;
}

/** One-line start-up description of the controller deployment mode (no secrets). */
export function controllerDeploymentSummary(mqttMode: string, redisConnected: boolean, held: boolean): string {
  if (mqttMode === 'local') {
    return 'local MQTT broker: this instance serves every 4G controller (run ONE backend instance)';
  }
  if (!redisConnected) {
    return 'no Redis: this instance is active for 4G controllers (run ONE backend instance, or set REDIS_URL for failover)';
  }
  return held
    ? 'Redis leader lock held: this instance is ACTIVE for 4G controllers (other instances stand by)'
    : 'Redis leader lock held elsewhere: this instance is on STANDBY for 4G controllers (503 CONTROLLER_STANDBY)';
}
