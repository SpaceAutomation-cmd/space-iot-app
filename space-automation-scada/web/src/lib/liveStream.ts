// WebSocket client for WS /api/v1/scada/projects/{id}/stream.
//
// Security: the access token is sent ONLY as the first message {"type":"auth","token":...}; it is
// never put in the URL (no query string, no path segment) and never logged.
// Reconnect: exponential backoff with jitter. Auth / permission / not-found closes (4401, 4403,
// 4404) stop reconnecting, because retrying with the same token cannot succeed. 4401 (session
// rejected or expired) ends in its own state, AUTH_EXPIRED, so the HMI can block the screen.
// Watchdog (Phase 2A hardening): if no message at all (data, alarm or heartbeat) arrives for 2x the
// server heartbeat (default 30 s before the first snapshot), the socket is treated as dead (e.g. a
// half-open TCP connection) and the client reconnects.
import type { StreamMessage } from './types';

export type StreamState = 'CONNECTING' | 'CONNECTED' | 'RECONNECTING' | 'DISCONNECTED' | 'AUTH_EXPIRED';

export interface WebSocketLike {
  readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface StreamOptions {
  url: string;
  getToken: () => string | null;
  onMessage: (msg: StreamMessage) => void;
  onState?: (state: StreamState, detail?: { code?: number; reason?: string; retryInMs?: number }) => void;
  createSocket?: WebSocketFactory;
  baseDelayMs?: number;
  maxDelayMs?: number;
  random?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** No-message watchdog before the first snapshot (ms); afterwards 2x the server's heartbeatSeconds. 0 = off. */
  watchdogMs?: number;
  setWatchdog?: (fn: () => void, ms: number) => unknown;
  clearWatchdog?: (handle: unknown) => void;
}

/** Close codes after which reconnecting with the same credentials is pointless. */
export const TERMINAL_CLOSE_CODES = new Set([4401, 4403, 4404]);
export const AUTH_CLOSE_CODE = 4401;
export const DEFAULT_WATCHDOG_MS = 30000;
const MIN_WATCHDOG_MS = 1000;
const OPEN = 1;

/** Watchdog period for a server heartbeat: 2x, never below 1 s. */
export function watchdogFor(heartbeatSeconds: number | undefined, fallbackMs: number): number {
  if (!fallbackMs) return 0;
  if (typeof heartbeatSeconds !== 'number' || !Number.isFinite(heartbeatSeconds) || heartbeatSeconds <= 0) return fallbackMs;
  return Math.max(MIN_WATCHDOG_MS, Math.round(2 * heartbeatSeconds * 1000));
}

export function backoffDelay(attempt: number, base: number, max: number, random: () => number): number {
  const exp = Math.min(max, base * 2 ** Math.max(0, attempt));
  return Math.round(exp / 2 + (random() * exp) / 2); // "equal jitter": [exp/2, exp]
}

export class LiveStreamClient {
  private socket: WebSocketLike | null = null;
  private timer: unknown = null;
  private watchdog: unknown = null;
  private watchdogMs: number;
  private attempt = 0;
  private stopped = true;
  private _state: StreamState = 'DISCONNECTED';
  private readonly o: Required<Omit<StreamOptions, 'onState'>> & Pick<StreamOptions, 'onState'>;

  constructor(options: StreamOptions) {
    if (/[?#]/.test(options.url)) throw new Error('stream URL must not carry a query string or fragment');
    // Per-field `??` (not `{...defaults, ...options}`): callers such as useLive pass optional
    // fields as explicit `undefined`, which a spread would copy over the defaults.
    this.o = {
      url: options.url,
      getToken: options.getToken,
      onMessage: options.onMessage,
      onState: options.onState,
      createSocket: options.createSocket ?? ((url) => new WebSocket(url) as unknown as WebSocketLike),
      baseDelayMs: options.baseDelayMs ?? 1000,
      maxDelayMs: options.maxDelayMs ?? 30000,
      random: options.random ?? Math.random,
      setTimer: options.setTimer ?? ((fn, ms) => setTimeout(fn, ms)),
      clearTimer: options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)),
      watchdogMs: options.watchdogMs ?? DEFAULT_WATCHDOG_MS,
      setWatchdog: options.setWatchdog ?? ((fn, ms) => setTimeout(fn, ms)),
      clearWatchdog: options.clearWatchdog ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)),
    };
    this.watchdogMs = this.o.watchdogMs;
  }

  get state(): StreamState {
    return this._state;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempt = 0;
    this.open('CONNECTING');
  }

  /** Stops for good: cancels a pending reconnect and detaches/closes the socket. */
  stop(): void {
    this.stopped = true;
    this.cancelTimer();
    this.dispose(1000, 'client closed');
    this.setState('DISCONNECTED');
  }

  private setState(s: StreamState, detail?: { code?: number; reason?: string; retryInMs?: number }): void {
    this._state = s;
    this.o.onState?.(s, detail);
  }

  private cancelTimer(): void {
    if (this.timer !== null) {
      this.o.clearTimer(this.timer);
      this.timer = null;
    }
  }

  private disarmWatchdog(): void {
    if (this.watchdog !== null) {
      this.o.clearWatchdog(this.watchdog);
      this.watchdog = null;
    }
  }

  /** (Re)starts the no-message watchdog for socket `s`. */
  private armWatchdog(s: WebSocketLike): void {
    this.disarmWatchdog();
    if (!this.watchdogMs) return;
    this.watchdog = this.o.setWatchdog(() => {
      this.watchdog = null;
      if (this.socket !== s || this.stopped) return;
      this.dispose(4000, 'watchdog: no message from the engine');
      this.scheduleReconnect(undefined, 'WATCHDOG');
    }, this.watchdogMs);
  }

  /** Detaches every handler first, so a late event from an old socket can never touch state. */
  private dispose(code?: number, reason?: string): void {
    this.disarmWatchdog();
    const s = this.socket;
    this.socket = null;
    if (!s) return;
    s.onopen = s.onmessage = s.onclose = s.onerror = null;
    try {
      s.close(code, reason);
    } catch {
      /* already closed */
    }
  }

  private open(state: StreamState): void {
    this.cancelTimer();
    this.dispose();
    const token = this.o.getToken();
    if (!token) {
      this.stopped = true;
      this.setState('DISCONNECTED', { reason: 'NO_TOKEN' });
      return;
    }
    this.setState(state);
    this.watchdogMs = this.o.watchdogMs;   // until this connection's snapshot says otherwise
    const s = this.o.createSocket(this.o.url);
    this.socket = s;
    this.armWatchdog(s);
    s.onopen = () => {
      if (this.socket !== s) return;
      const current = this.o.getToken();
      if (!current) {
        this.dispose(1000, 'no token');
        return;
      }
      s.send(JSON.stringify({ type: 'auth', token: current }));
    };
    s.onmessage = (ev) => {
      if (this.socket !== s || typeof ev.data !== 'string') return;
      let msg: StreamMessage;
      try {
        msg = JSON.parse(ev.data) as StreamMessage;
      } catch {
        return;
      }
      if (msg.type === 'snapshot') {
        this.attempt = 0;
        this.watchdogMs = watchdogFor(msg.heartbeatSeconds, this.o.watchdogMs);
        this.setState('CONNECTED');
      }
      this.armWatchdog(s);   // any message proves the link is alive
      this.o.onMessage(msg);
    };
    s.onerror = () => {
      /* onclose follows and decides */
    };
    s.onclose = (ev) => {
      if (this.socket !== s) return;
      this.socket = null;
      this.disarmWatchdog();
      s.onopen = s.onmessage = s.onclose = s.onerror = null;
      if (this.stopped) return;
      if (TERMINAL_CLOSE_CODES.has(ev.code)) {
        this.stopped = true;
        this.setState(ev.code === AUTH_CLOSE_CODE ? 'AUTH_EXPIRED' : 'DISCONNECTED', { code: ev.code, reason: ev.reason });
        return;
      }
      this.scheduleReconnect(ev.code, ev.reason);
    };
  }

  private scheduleReconnect(code?: number, reason?: string): void {
    const delay = backoffDelay(this.attempt, this.o.baseDelayMs, this.o.maxDelayMs, this.o.random);
    this.attempt += 1;
    this.setState('RECONNECTING', { code, reason, retryInMs: delay });
    this.timer = this.o.setTimer(() => {
      this.timer = null;
      if (!this.stopped) this.open('RECONNECTING');
    }, delay);
  }

  /** For tests / diagnostics: the current watchdog period (0 = off). */
  get watchdogPeriodMs(): number {
    return this.watchdogMs;
  }

  /** For tests / diagnostics. */
  get isOpen(): boolean {
    return this.socket?.readyState === OPEN;
  }
}
