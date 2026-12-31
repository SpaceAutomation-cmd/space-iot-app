/**
 * USB (Web Serial) link to a rule controller: the text protocol, a small request queue, and the
 * upload-and-verify sequence. The browser API is reached only through serialApi(), which returns null
 * where it does not exist (Firefox, Safari, phones, http:// pages, server rendering).
 *
 * Outputs reported here are commands the controller issued, not electrical feedback.
 */
import {
  CardChannel, PlcProject, PlcRule, cpuPinProblem, customPins, normalizeRule, pinList, programError, unusedFirmwarePins, usesExpansion,
} from '@/lib/plcProject';
import { hardwareCapabilities, hardwareOf } from '@/lib/plcHardware';

// ─── Browser API (minimal types: TypeScript's DOM library has none for Web Serial) ───────────────

export interface SerialPortLike {
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
  open(options: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
  setSignals?(signals: { dataTerminalReady?: boolean; requestToSend?: boolean }): Promise<void>;
}
export interface SerialLike { requestPort(): Promise<SerialPortLike> }

export function serialApi(): SerialLike | null {
  if (typeof navigator === 'undefined') return null;
  const serial = (navigator as Navigator & { serial?: SerialLike }).serial;
  return serial && typeof serial.requestPort === 'function' ? serial : null;
}

export const BAUD_RATE = 115_200;
/** Readings older than this are shown as unknown. */
export const FRESH_MS = 5_000;
const MAX_BUFFER = 8_192;

// ─── Telemetry ───────────────────────────────────────────────────────────────

export interface RuleState { kind: number; condition: boolean; out: boolean; count: number; remainMs: number; at: number }
export interface PlcTelemetry {
  at: number | null;
  mode: 'RUN' | 'STOP' | null;
  i2c: 'OK' | 'FAULT' | 'SKIPPED' | null;
  error: string | null;
  ioAt: number | null;
  di: number; do: number; ai: [number, number]; ao: [number, number];
  remoteAt: number | null;
  /** remoteDo = the controller's command to the module (RDO_CMD in CPU_IO, dated by ioAt). */
  remoteDi: number; remoteDo: number; remoteAi: number[];
  cpuId: string | null;
  moduleId: string | null;
  rules: Record<number, RuleState>;
}

export const EMPTY_TELEMETRY: PlcTelemetry = {
  at: null, mode: null, i2c: null, error: null, ioAt: null, di: 0, do: 0, ai: [0, 0], ao: [0, 0],
  remoteAt: null, remoteDi: 0, remoteDo: 0, remoteAi: [], cpuId: null, moduleId: null, rules: {},
};

const STATUS_LINE = /^CPU (RUN|STOP) \| I2C (OK|FAULT|SKIPPED) \| RX_COUNT=\d+ \| AI=(\d+),(\d+) \| REMOTE_DI=0x([0-9A-Fa-f]+) \| REMOTE_AI=(\d+) \| ERROR=(.+)$/;
const IO_LINE = /^CPU_IO \| DI=0x([0-9A-Fa-f]+) \| DO=0x([0-9A-Fa-f]+) \| AI=(\d+),(\d+) \| AO=(\d+),(\d+) \| RDO_CMD=0x([0-9A-Fa-f]+)$/;
const REMOTE_LINE = /^REMOTE_EXT PROFILE=(?:DIO8_PROTO|HYBRID8_PROTO|LEGACY) DI=0x([0-9A-Fa-f]+) DO=0x[0-9A-Fa-f]+ AI=(\d+),(\d+) VALID=([01])$/;
const RULE_LINE = /^RULE_STATE (\d+) KIND=(\d+) COND=(\d+) OUT=(\d+) COUNT=(\d+) REMAIN=(\d+)$/;
const ID_LINE = /^(?:CPU ID: |DEVICE UID=)([0-9A-F]{12})$/;
const MODULE_ID_LINE = /^(?:MODULE ID: |DEVICE MODULE_UID=)([0-9A-F]{12})$/;

/** Telemetry after one received line; the same object when the line carries none. */
export function readLine(t: PlcTelemetry, line: string, now: number): PlcTelemetry {
  let m = STATUS_LINE.exec(line);
  if (m) {
    const ok = m[2] === 'OK';
    return {
      ...t, at: now, mode: m[1] as 'RUN' | 'STOP', i2c: m[2] as PlcTelemetry['i2c'], error: m[7] === 'NONE' ? null : m[7],
      ai: [Number(m[3]), Number(m[4])], remoteAt: ok ? now : null, remoteDi: parseInt(m[5], 16),
      // This line has one analog value; a second one only comes in REMOTE_EXT.
      remoteAi: [Number(m[6]), ...t.remoteAi.slice(1)],
    };
  }
  m = IO_LINE.exec(line);
  if (m) {
    return {
      ...t, ioAt: now, di: parseInt(m[1], 16), do: parseInt(m[2], 16), ai: [Number(m[3]), Number(m[4])],
      ao: [Number(m[5]), Number(m[6])], remoteDo: parseInt(m[7], 16),
    };
  }
  m = REMOTE_LINE.exec(line);
  if (m) {
    if (m[4] !== '1') return { ...t, remoteAt: null };
    return { ...t, remoteAt: now, remoteDi: parseInt(m[1], 16), remoteAi: [Number(m[2]), Number(m[3])] };
  }
  m = RULE_LINE.exec(line);
  if (m) {
    const index = Number(m[1]);
    if (index > 3) return t;
    const state: RuleState = { kind: Number(m[2]), condition: m[3] !== '0', out: m[4] !== '0', count: Number(m[5]), remainMs: Number(m[6]), at: now };
    return { ...t, rules: { ...t.rules, [index]: state } };
  }
  m = ID_LINE.exec(line);
  if (m) return { ...t, cpuId: m[1] };
  m = MODULE_ID_LINE.exec(line);
  if (m) return { ...t, moduleId: m[1] };
  return t;
}

export const isFresh = (at: number | null | undefined, now: number): boolean => typeof at === 'number' && now - at < FRESH_MS;

/** Digital value the controller last reported for an address; null when there is no current reading. */
export function digitalValue(t: PlcTelemetry, address: string, now: number): boolean | null {
  const m = /^(CPU|0x42)\.(DI|DO)([1-8])$/.exec(address);
  if (!m || !isFresh(m[1] === '0x42' && m[2] === 'DI' ? t.remoteAt : t.ioAt, now)) return null;
  const mask = m[1] === 'CPU' ? (m[2] === 'DI' ? t.di : t.do) : (m[2] === 'DI' ? t.remoteDi : t.remoteDo);
  return (mask & (1 << (Number(m[3]) - 1))) !== 0;
}

/** Raw analog count; null when there is no current reading. */
export function analogValue(t: PlcTelemetry, address: string, now: number): number | null {
  const m = /^(CPU|0x42)\.(AI|AO)([12])$/.exec(address);
  if (!m) return null;
  const i = Number(m[3]) - 1;
  if (m[1] === 'CPU') return isFresh(t.ioAt, now) ? (m[2] === 'AI' ? t.ai : t.ao)[i] : null;
  return m[2] === 'AI' && isFresh(t.remoteAt, now) ? t.remoteAi[i] ?? null : null;
}

export const ruleState = (t: PlcTelemetry, index: number, now: number): RuleState | null => {
  const s = t.rules[index];
  return s && isFresh(s.at, now) && isFresh(t.at, now) && t.mode === 'RUN' ? s : null;
};

// ─── Program protocol ────────────────────────────────────────────────────────

const ruleFields = (raw: PlcRule): string => {
  const r = normalizeRule(raw);
  return [r.input, r.condition, r.logic, r.input2, r.output, r.action, r.delayMs, r.kind, r.targetCount, r.resetInput].join(' ');
};

const RULE_READBACK = /^PROG RULE3 (\d+) (\S+) (ON|OFF) (SINGLE|AND|OR) (\S+) (\S+) (ON|OFF) (\d+) (TON|TOF|LATCH|CTU) (\d+) (\S+)$/;
export interface CpuProgram { rules: PlcRule[]; hash: string }

/** The reply to PROG SHOW. Throws when it is incomplete or reports no active program. */
export function parseProgram(lines: string[]): CpuProgram {
  const states = lines.filter((l) => l.startsWith('PROG STATE='));
  const m = states.length === 1 ? /^PROG STATE=ACTIVE COUNT=(\d+) HASH=([0-9A-F]{8})$/.exec(states[0]) : null;
  if (!m) throw new Error('The controller reports no active rule program.');
  const rules = lines.filter((l) => l.startsWith('PROG RULE')).map((line, i): PlcRule => {
    const r = RULE_READBACK.exec(line);
    if (!r || Number(r[1]) !== i) throw new Error('The controller sent a rule that could not be read.');
    return {
      input: r[2], condition: r[3] as PlcRule['condition'], logic: r[4] as PlcRule['logic'], input2: r[5], output: r[6],
      action: r[7] as PlcRule['action'], delayMs: Number(r[8]), kind: r[9] as PlcRule['kind'], targetCount: Number(r[10]), resetInput: r[11],
    };
  });
  if (rules.length !== Number(m[1])) throw new Error('The controller sent an incomplete program.');
  return { rules, hash: m[2] };
}

/** Field-by-field comparison of what the controller stores with what the project would upload. */
export const programMatches = (cpu: PlcRule[], project: PlcRule[]): boolean =>
  cpu.length === project.length && cpu.every((r, i) =>
    [r.input, r.condition, r.logic, r.input2, r.output, r.action, r.delayMs, r.kind, r.targetCount, r.resetInput].join(' ') === ruleFields(project[i]));

export interface CardReading { id: string; profile: string; channels: CardChannel[] }
export function parseCardLines(lines: string[]): CardReading {
  const value = (key: string) => lines.find((l) => l.startsWith(`CARD ${key}=`))?.slice(key.length + 6) ?? '';
  const channels = lines.flatMap((l): CardChannel[] => {
    const m = /^CARD CH(\d+) GPIO(\d+) (OFF|DI|DO|AI|AO)$/.exec(l);
    return m ? [{ channel: Number(m[1]), gpio: Number(m[2]), mode: m[3] as CardChannel['mode'] }] : [];
  });
  return { id: value('UID'), profile: value('PROFILE'), channels };
}

// ─── Link ────────────────────────────────────────────────────────────────────

interface Waiter { pattern: RegExp; lines: string[]; resolve: (lines: string[]) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }

/** One open port. Requests run one at a time; send() (STOP) never waits for them. */
export class PlcLink {
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private waiter: Waiter | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private writes: Promise<unknown> = Promise.resolve();
  private reading: Promise<void> = Promise.resolve();
  private closed = false;

  private constructor(
    private readonly port: SerialPortLike,
    private readonly onLine: (line: string) => void,
    private readonly onClosed: (reason: string | null) => void,
  ) {}

  static async open(port: SerialPortLike, onLine: (line: string) => void, onClosed: (reason: string | null) => void): Promise<PlcLink> {
    await port.open({ baudRate: BAUD_RATE });
    // Released control lines make it less likely that the USB bridge resets the controller. Not every bridge has them.
    try { await port.setSignals?.({ dataTerminalReady: false, requestToSend: false }); } catch { /* optional */ }
    const link = new PlcLink(port, onLine, onClosed);
    link.reading = link.readLoop();
    return link;
  }

  private async readLoop(): Promise<void> {
    let reason: string | null = 'The USB connection was lost.';
    let buffer = '';
    const decoder = new TextDecoder();
    try {
      while (!this.closed && this.port.readable) {
        this.reader = this.port.readable.getReader();
        try {
          for (;;) {
            const { value, done } = await this.reader.read();
            if (done) return;
            buffer += decoder.decode(value, { stream: true });
            const parts = buffer.split('\n');
            buffer = parts.pop() ?? '';
            if (buffer.length > MAX_BUFFER) buffer = buffer.slice(-MAX_BUFFER / 2);
            for (const part of parts) this.receive(part.trim());
          }
        } catch {
          // Framing / overrun errors leave a new readable stream; a removed cable leaves none.
          buffer = '';
        } finally {
          this.reader.releaseLock();
          this.reader = null;
        }
      }
    } finally {
      if (this.closed) reason = null;
      this.fail('The connection was closed before the controller replied.');
      if (!this.closed) {
        this.closed = true;
        try { await this.port.close(); } catch { /* already gone */ }
      }
      this.onClosed(reason);
    }
  }

  private receive(line: string): void {
    if (!line || /[^\x20-\x7E]/.test(line)) return;   // garbled bytes: never read as a status
    this.onLine(line);
    const w = this.waiter;
    if (!w) return;
    w.lines.push(line);
    if (!w.pattern.test(line)) return;
    this.waiter = null;
    clearTimeout(w.timer);
    w.resolve(w.lines);
  }

  private fail(message: string): void {
    const w = this.waiter;
    if (!w) return;
    this.waiter = null;
    clearTimeout(w.timer);
    w.reject(new Error(message));
  }

  /** Writes one line now. */
  send(command: string): Promise<void> {
    const write = this.writes.then(async () => {
      if (this.closed || !this.port.writable) throw new Error('The controller is not connected.');
      const writer = this.port.writable.getWriter();
      try { await writer.write(new TextEncoder().encode(`${command}\n`)); } finally { writer.releaseLock(); }
    });
    this.writes = write.catch(() => undefined);
    return write;
  }

  /** Sends a command and resolves with the lines received up to and including the one matching `until`. */
  request(command: string, until: RegExp, timeoutMs = 4_000): Promise<string[]> {
    const run = this.queue.then(() => new Promise<string[]>((resolve, reject) => {
      if (this.closed) { reject(new Error('The controller is not connected.')); return; }
      const timer = setTimeout(() => this.fail(`The controller did not answer ${command.split(' ').slice(0, 2).join(' ')}.`), timeoutMs);
      this.waiter = { pattern: until, lines: [], resolve, reject, timer };
      this.send(command).catch((e: Error) => this.fail(e.message));
    }));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Closes the port. Sends nothing: a running program keeps running. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try { await this.reader?.cancel(); } catch { /* the port is already gone */ }
    await this.reading;
    try { await this.port.close(); } catch { /* already closed */ }
  }
}

const last = (lines: string[]): string => lines[lines.length - 1] ?? '';

export const readProgram = async (link: PlcLink): Promise<CpuProgram> =>
  parseProgram(await link.request('PROG SHOW', /^PROG END$/, 5_000));

export async function readCard(link: PlcLink): Promise<CardReading> {
  const lines = await link.request('CARD SHOW', /^CARD (END|ERROR)/, 5_000);
  if (last(lines) !== 'CARD END') throw new Error(`The controller could not read the I/O card (${last(lines)}).`);
  return parseCardLines(lines);
}

/** Asks the controller for its ID. Waits for the module's ID too only when it is needed (none may be fitted). */
export async function readIds(link: PlcLink, withModule: boolean): Promise<{ cpuId: string; moduleId: string | null }> {
  const lines = await link.request('ID', withModule ? /^MODULE ID: / : /^CPU ID: /, 4_000);
  const find = (re: RegExp) => lines.map((l) => re.exec(l)?.[1]).find(Boolean) ?? null;
  const cpuId = find(/^CPU ID: ([0-9A-F]{12})$/);
  if (!cpuId) throw new Error('The controller did not report its CPU ID.');
  return { cpuId, moduleId: find(/^MODULE ID: ([0-9A-F]{12})$/) };
}

// ─── Upload ──────────────────────────────────────────────────────────────────

export interface UploadCheck { key: string; label: string; ok: boolean; hint: string }

/** The user's statement that nothing is wired to these pins of this controller. Never saved with the project. */
export interface UnusedPinsConfirmation { cpuId: string; pins: string }

export const confirmUnusedPins = (p: PlcProject, cpuId: string): UnusedPinsConfirmation => ({ cpuId, pins: pinList(unusedFirmwarePins(p)) });

/** True when no firmware pin is left unused, or the user confirmed exactly these pins on this controller. */
const unusedPinsConfirmed = (p: PlcProject, cpuId: string | null | undefined, confirmed: UnusedPinsConfirmation | null): boolean => {
  const pins = pinList(unusedFirmwarePins(p));
  return !pins || (!!cpuId && confirmed?.cpuId === cpuId && confirmed.pins === pins);
};

/** Everything that must hold before an upload. The upload button stays disabled until all are ok. */
export function uploadChecks(p: PlcProject, t: PlcTelemetry, connected: boolean, now: number, confirmed: UnusedPinsConfirmation | null = null): UploadCheck[] {
  const live = connected && isFresh(t.at, now);
  const error = programError(p);
  const hardware = hardwareCapabilities(hardwareOf(p));
  const pins = cpuPinProblem(p);
  const unused = pinList(unusedFirmwarePins(p));
  const expansion = usesExpansion(p.rules);
  const busOk = live && (t.i2c === 'OK' || (!expansion && t.i2c === 'SKIPPED'));
  return [
    { key: 'rules', label: 'Rules are complete', ok: !error, hint: error ?? '' },
    { key: 'board', label: 'Board can run uploaded rules', ok: hardware.usbUpload, hint: hardware.upload },
    ...(customPins(p) ? [{ key: 'pins', label: 'Pins match the rule firmware', ok: !pins, hint: `${pins} Upload is blocked so that a rule cannot switch the wrong pin. Change the pins in step 2.` }] : []),
    ...(unused ? [{
      key: 'unused', label: 'Nothing is wired to unused firmware pins', ok: connected && unusedPinsConfirmed(p, t.cpuId, confirmed),
      hint: `The rule firmware also operates ${unused}, which your pinout leaves unused. ${connected && t.cpuId ? 'Check the wiring, then confirm below.' : 'You can confirm the wiring once the controller is connected.'}`,
    }] : []),
    { key: 'usb', label: 'Controller connected over USB', ok: connected, hint: 'Connect the controller in step 1.' },
    {
      key: 'cpu', label: 'Controller matches the project', ok: connected && !!t.cpuId && (!p.cpu.id || p.cpu.id === t.cpuId),
      hint: !connected || !t.cpuId ? 'The controller has not reported its CPU ID yet.' : `The project is for the controller with CPU ID ${p.cpu.id}, but ${t.cpuId} is connected.`,
    },
    { key: 'stop', label: 'Controller is stopped', ok: live && t.mode === 'STOP', hint: live ? 'Press STOP first.' : 'No current status from the controller.' },
    {
      key: 'bus', label: expansion ? 'I/O module responds' : 'I/O bus is healthy', ok: busOk,
      hint: !live ? 'No current status from the controller.' : `The controller reports I2C ${t.i2c ?? 'unknown'}.`,
    },
  ];
}

export interface UploadResult { cpuId: string; hash: string }

/**
 * Identify → stage → commit → read back → compare. Resolves only when the controller returned exactly the
 * project's rules; otherwise it discards the staged rules and throws.
 */
export async function uploadProgram(link: PlcLink, p: PlcProject, onStep: (message: string) => void, confirmed: UnusedPinsConfirmation | null = null): Promise<UploadResult> {
  const invalid = programError(p);
  if (invalid) throw new Error(invalid);
  const hardware = hardwareCapabilities(hardwareOf(p));
  if (!hardware.usbUpload) throw new Error(hardware.upload);
  const pins = cpuPinProblem(p);
  if (pins) throw new Error(pins);
  const unconfirmed = `Confirm that nothing is wired to ${pinList(unusedFirmwarePins(p))}: the rule firmware operates these pins although your pinout leaves them unused.`;
  if (!unusedPinsConfirmed(p, confirmed?.cpuId, confirmed)) throw new Error(unconfirmed);
  const rules = p.rules.map(normalizeRule);
  onStep('Checking which controller is connected');
  const expansion = usesExpansion(rules);
  const ids = await readIds(link, expansion);
  if (p.cpu.id && ids.cpuId !== p.cpu.id) throw new Error(`The project is for the controller with CPU ID ${p.cpu.id}, but ${ids.cpuId} is connected.`);
  if (!unusedPinsConfirmed(p, ids.cpuId, confirmed)) throw new Error(unconfirmed);
  const registered = p.modules.find((m) => m.address === '0x42')?.id;
  if (registered && expansion && ids.moduleId !== registered) {
    throw new Error(`The project is for I/O module ${registered}, but ${ids.moduleId ?? 'none'} is connected.`);
  }
  let committed = false;
  try {
    const expect = async (command: string, until: RegExp, wanted: (reply: string) => boolean, timeoutMs?: number) => {
      const reply = last(await link.request(command, until, timeoutMs));
      if (!wanted(reply)) throw new Error(`The controller refused the program (${reply}).`);
    };
    await expect(`PROG BEGIN ${rules.length}`, /^PROG (READY|ERROR)/, (r) => r.startsWith('PROG READY'));
    for (let i = 0; i < rules.length; i++) {
      onStep(`Sending rule ${i + 1} of ${rules.length}`);
      await expect(`PROG ADD3 ${ruleFields(rules[i])}`, /^PROG (ADDED|ERROR)/, (r) => r === `PROG ADDED ${i + 1}`);
    }
    onStep('Saving to controller memory');
    await expect('PROG COMMIT', /^PROG (COMMITTED|ERROR)/, (r) => r.startsWith(`PROG COMMITTED COUNT=${rules.length} `), 6_000);
    committed = true;
    onStep('Reading the program back');
    const stored = await readProgram(link);
    if (!programMatches(stored.rules, rules)) throw new Error('The program read back from the controller differs from the project.');
    return { cpuId: ids.cpuId, hash: stored.hash };
  } catch (e) {
    if (!committed) { try { await link.send('PROG ABORT'); } catch { /* the link is gone; nothing was committed */ } }
    throw e;
  }
}
