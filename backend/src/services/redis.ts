/**
 * Optional Redis for multi-instance deployments (audit H5).
 *
 * REDIS_URL set (redis:// or rediss://):
 *   - rate limits are shared by every instance (rate-limit-redis, via RateLimitStore below);
 *   - Socket.IO rooms span instances (@socket.io/redis-adapter, wired in server.ts);
 *   - device pairing codes live in Redis with a TTL (controllers/deviceController.ts);
 *   - background sweeps run on ONE instance at a time (LeaderLock: SET NX PX + compare-and-renew).
 * REDIS_URL unset (local development, single instance): everything stays in process memory, as
 * before; nothing has to be installed or running. A Redis outage at runtime falls back to memory
 * for rate limits and keeps the current leader's sweeps running (the lock is renewed when Redis
 * answers again), so it never takes the API down.
 *
 * The URL (it may hold a password) is never logged.
 */
import crypto from 'crypto';
import { createClient } from 'redis';
import { MemoryStore, type ClientRateLimitInfo, type IncrementResponse, type Options as RateLimitOptions, type Store } from 'express-rate-limit';
import { RedisStore } from 'rate-limit-redis';

const makeClient = (url: string) =>
  createClient({ url, socket: { reconnectStrategy: (retries: number) => Math.min(retries * 500, 5_000), connectTimeout: 10_000 } });
export type RedisClient = ReturnType<typeof makeClient>;

let client: RedisClient | null = null;
let ready = false;

export function redisUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = String(env.REDIS_URL ?? '').trim();
  return /^rediss?:\/\//i.test(raw) ? raw : null;
}

/** The connected client, or null (no REDIS_URL, not connected yet, or currently unreachable). */
export function getRedis(): RedisClient | null {
  return client && ready ? client : null;
}

/**
 * Connect when REDIS_URL is set. Never throws: without Redis the server runs in single-instance
 * memory mode. Returns the client when connected.
 */
export async function initRedis(env: NodeJS.ProcessEnv = process.env): Promise<RedisClient | null> {
  const url = redisUrl(env);
  if (!url) {
    if (String(env.REDIS_URL ?? '').trim()) console.warn('[Redis] REDIS_URL must start with redis:// or rediss://; ignoring it');
    console.log('[Redis] REDIS_URL not set: in-memory rate limits, pairing codes and sweeps; single-instance Socket.IO (fine for one backend instance)');
    return null;
  }
  if (client) return getRedis();
  const c = makeClient(url);
  client = c;
  let lastError = 0;
  c.on('ready', () => { ready = true; console.log('[Redis] Connected'); });
  c.on('end', () => { ready = false; });
  c.on('reconnecting', () => { ready = false; });
  c.on('error', (err: Error) => {
    ready = false;
    if (Date.now() - lastError > 60_000) { lastError = Date.now(); console.error('[Redis] Error (falling back to memory until it recovers):', err.message); }
  });
  try {
    await c.connect();
    ready = true;
    return c;
  } catch (err) {
    console.error('[Redis] Initial connection failed; continuing in memory mode while it retries:', (err as Error).message);
    return null;
  }
}

/** Disconnect on shutdown (SIGINT / SIGTERM). Never throws. */
export async function closeRedis(): Promise<void> {
  const c = client;
  client = null;
  ready = false;
  if (!c) return;
  try {
    if (c.isOpen) await c.quit();
  } catch {
    try { c.destroy(); } catch { /* already closed */ }
  }
}

/** Test hook: use this client (or none). */
export function setRedisClientForTests(c: RedisClient | null, isReady = !!c): void {
  client = c;
  ready = isReady;
}

// ─── Rate-limit store ─────────────────────────────────────────────────────────

/**
 * express-rate-limit store: Redis (shared by all instances) while Redis is connected, process
 * memory otherwise. The Redis store is created on first use, after the client is connected (its
 * constructor loads Lua scripts). One instance per limiter (express-rate-limit requires it).
 */
export class RateLimitStore implements Store {
  readonly prefix: string;
  private readonly memory = new MemoryStore();
  private redisStore: RedisStore | null = null;
  private redisFor: RedisClient | null = null;
  private options: RateLimitOptions | null = null;
  private warned = 0;

  constructor(prefix: string, private readonly redis: () => RedisClient | null = getRedis) {
    this.prefix = prefix;
  }

  init(options: RateLimitOptions): void {
    this.options = options;
    this.memory.init(options);
  }

  private active(): Store {
    const c = this.redis();
    if (!c) return this.memory;
    if (!this.redisStore || this.redisFor !== c) {
      this.redisStore = new RedisStore({ prefix: this.prefix, sendCommand: (...args: string[]) => c.sendCommand(args) as Promise<any> });
      if (this.options) this.redisStore.init(this.options);
      this.redisFor = c;
    }
    return this.redisStore;
  }

  private async run<T>(fn: (s: Store) => Promise<T> | T, fallback: (s: Store) => Promise<T> | T): Promise<T> {
    const store = this.active();
    if (store === this.memory) return fn(store);
    try {
      return await fn(store);
    } catch (err) {
      if (Date.now() - this.warned > 60_000) { this.warned = Date.now(); console.error('[Redis] Rate-limit store error; using memory:', (err as Error).message); }
      return fallback(this.memory);
    }
  }

  increment(key: string): Promise<IncrementResponse> {
    return this.run((s) => s.increment(key), (m) => m.increment(key));
  }

  async decrement(key: string): Promise<void> {
    await this.run((s) => s.decrement(key), (m) => m.decrement(key));
  }

  async resetKey(key: string): Promise<void> {
    await this.run((s) => s.resetKey(key), (m) => m.resetKey(key));
  }

  async get(key: string): Promise<ClientRateLimitInfo | undefined> {
    return this.run((s) => s.get?.(key), (m) => m.get?.(key));
  }
}

// ─── Leader lock ──────────────────────────────────────────────────────────────

/** The few Redis commands the lock needs (a real client, or a fake in tests). */
export interface LockBackend {
  /** SET key value NX PX ttl → true when set. */
  setNx(key: string, value: string, ttlMs: number): Promise<boolean>;
  /** PEXPIRE only while the value is still ours → true when renewed. */
  renew(key: string, value: string, ttlMs: number): Promise<boolean>;
  /** DEL only while the value is still ours. */
  release(key: string, value: string): Promise<void>;
}

const RENEW_SCRIPT = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end";
const RELEASE_SCRIPT = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

export function redisLockBackend(c: RedisClient): LockBackend {
  return {
    setNx: async (key, value, ttlMs) => (await c.set(key, value, { NX: true, PX: ttlMs } as any)) === 'OK',
    renew: async (key, value, ttlMs) => Number(await c.eval(RENEW_SCRIPT, { keys: [key], arguments: [value, String(ttlMs)] })) === 1,
    release: async (key, value) => { await c.eval(RELEASE_SCRIPT, { keys: [key], arguments: [value] }); },
  };
}

/**
 * One holder at a time for `key` (e.g. the background sweeps). Without a backend (no Redis) every
 * process is the leader, which is the single-instance behaviour. With Redis: the holder renews the
 * lock (PX ttl) on every check; another instance takes over at most `ttlMs` after the holder stops.
 * If Redis is unreachable, the current holder keeps leading (sweeps are idempotent) and a
 * non-holder waits.
 */
export class LeaderLock {
  readonly id = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  private held = false;

  constructor(
    private readonly key: string,
    private readonly ttlMs: number,
    private readonly backend: () => LockBackend | null,
  ) {}

  get isHeld(): boolean { return this.held; }

  /** Acquire or renew; true when this process may run the guarded work now. */
  async check(): Promise<boolean> {
    const b = this.backend();
    if (!b) { this.held = true; return true; }
    try {
      if (this.held && (await b.renew(this.key, this.id, this.ttlMs))) return true;
      const was = this.held;
      this.held = await b.setNx(this.key, this.id, this.ttlMs);
      if (this.held && !was) console.log(`[Leader] ${this.key}: this instance now runs the background sweeps`);
      if (!this.held && was) console.log(`[Leader] ${this.key}: lost the lock to another instance`);
      return this.held;
    } catch {
      return this.held;
    }
  }

  async release(): Promise<void> {
    const b = this.backend();
    if (!b || !this.held) { this.held = false; return; }
    this.held = false;
    try { await b.release(this.key, this.id); } catch { /* expires by itself */ }
  }
}

/** The leader lock of the background sweeps in server.ts (60 s TTL, renewed every sweep tick). */
export const sweepLeader = new LeaderLock('spaceiot:leader:sweeps', 60_000, () => {
  const c = getRedis();
  return c ? redisLockBackend(c) : null;
});
