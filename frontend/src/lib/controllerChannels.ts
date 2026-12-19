/**
 * 4G controller channel configuration — PURE helpers (no React, no store, no fetch).
 *
 * Channel configuration is saved through PUT /api/controllers/:id/channels: tags, DI state text,
 * the DI that confirms a DO's equipment is running, AI units with linear scaling and (Phase 2A)
 * AI alarm limits / DI alarm rules evaluated by the backend alarm engine. It never changes what
 * the controller reports or how commands are confirmed.
 * Limits mirror backend controllerProtocol (CHANNEL_*_MAX) — keep in sync.
 */

export const CHANNEL_TAG_MAX = 40;
export const CHANNEL_STATE_TEXT_MAX = 20;
export const CHANNEL_UNIT_MAX = 12;
export const CHANNEL_ALARM_MESSAGE_MAX = 120;

/** Phase 2A alarm rule vocabularies — mirror backend controllerProtocol (DI_ALARM_*). */
export const DI_ALARM_STATES = ['NONE', 'HIGH', 'LOW'] as const;
export type DiAlarmState = (typeof DI_ALARM_STATES)[number];
export const DI_ALARM_SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'WARNING'] as const;
export type DiAlarmSeverity = (typeof DI_ALARM_SEVERITIES)[number];
/** AI limit keys in ascending order (must be strictly increasing when set). */
export const AI_LIMIT_KEYS = ['lowLow', 'low', 'high', 'highHigh'] as const;
export type AiLimitKey = (typeof AI_LIMIT_KEYS)[number];
export const AI_LIMIT_LABELS: Record<AiLimitKey, { short: string; long: string }> = {
  lowLow: { short: 'LL', long: 'Low-Low' },
  low: { short: 'L', long: 'Low' },
  high: { short: 'H', long: 'High' },
  highHigh: { short: 'HH', long: 'High-High' },
};

export interface DiChannel {
  tag?: string; onText?: string; offText?: string;
  alarmOnState?: DiAlarmState; alarmSeverity?: DiAlarmSeverity; alarmMessage?: string;
}
export interface DoChannel { tag?: string; feedbackDi?: number }
export interface AiChannel {
  tag?: string;
  unit?: string;
  inMin?: number; inMax?: number; outMin?: number; outMax?: number;
  decimals?: number;
  /** Alarm limits in ENGINEERING units (the scaled value; volts when unscaled). */
  alarmsEnabled?: boolean;
  lowLow?: number; low?: number; high?: number; highHigh?: number;
  deadband?: number;
}
export interface ControllerChannels { di: DiChannel[]; do: DoChannel[]; ai: AiChannel[] }
export interface ChannelCounts { di: number; do: number; ai: number }

// ─── I/O counts (0-to-N per type) ─────────────────────────────────────────────
// A controller stores its own counts (controller.io) when it was registered from a board profile or
// an I/O preset; older controllers have none and use the model's 4 DI / 4 DO / 2 AI / 2 AO. Limits
// mirror backend controllerProtocol IO_LIMITS (and CHANNEL_LIMITS in lib/hardwareCatalog.ts).

export interface IoCounts { di: number; do: number; ai: number; ao: number }
export const IO_KINDS = ['di', 'do', 'ai', 'ao'] as const;
export type IoKind = (typeof IO_KINDS)[number];
export const IO_LIMITS: Readonly<IoCounts> = Object.freeze({ di: 16, do: 16, ai: 8, ao: 2 });
/** Model io-4di4do-2ai2ao: the counts of every controller registered without its own. */
export const LEGACY_IO: Readonly<IoCounts> = Object.freeze({ di: 4, do: 4, ai: 2, ao: 2 });

/** Valid counts (integers 0..IO_LIMITS, at least one channel), or null. */
export function normalizeIoCounts(raw: unknown): IoCounts | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const out = { di: 0, do: 0, ai: 0, ao: 0 };
  for (const k of IO_KINDS) {
    const v = r[k];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > IO_LIMITS[k]) return null;
    out[k] = v;
  }
  return out.di + out.do + out.ai + out.ao >= 1 ? out : null;
}

/** The counts a controller works with: its own when valid, otherwise the model's 4/4/2/2 (same rule as the backend's effectiveIo). */
export function effectiveIoCounts(controller: { io?: unknown } | null | undefined): IoCounts {
  return normalizeIoCounts(controller?.io) ?? { ...LEGACY_IO };
}

export const sameIoCounts = (a: IoCounts, b: IoCounts) => IO_KINDS.every((k) => a[k] === b[k]);
/** "0 DI · 0 DO · 4 AI · 0 AO". */
export const ioSummary = (io: IoCounts) => IO_KINDS.map((k) => `${io[k]} ${k.toUpperCase()}`).join(' · ');

/**
 * Which parts of the controller screens apply: a type with 0 channels has no panel; AI trends
 * need AI; the DI/DO history strip needs DI or DO; the DO feedback-DI picker needs DIs; channel
 * configuration exists for DI, DO and AI (AO has none).
 */
export function ioSections(io: IoCounts) {
  return {
    di: io.di > 0, do: io.do > 0, ai: io.ai > 0, ao: io.ao > 0,
    aiTrends: io.ai > 0,
    dioHistory: io.di + io.do > 0,
    doFeedback: io.do > 0 && io.di > 0,
    channelConfig: io.di + io.do + io.ai > 0,
    outputs: io.do + io.ao > 0,
  };
}

const str = (v: unknown, max: number): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined;
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** Safe copy of an API channels object; anything unexpected is dropped. */
export function pickChannels(raw: unknown): ControllerChannels | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const list = (v: unknown) => (Array.isArray(v) ? v.map((x) => (x && typeof x === 'object' ? (x as Record<string, unknown>) : {})) : []);
  const compact = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
  return {
    di: list(r.di).map((c) => compact({
      tag: str(c.tag, CHANNEL_TAG_MAX), onText: str(c.onText, CHANNEL_STATE_TEXT_MAX), offText: str(c.offText, CHANNEL_STATE_TEXT_MAX),
      alarmOnState: (DI_ALARM_STATES as readonly string[]).includes(c.alarmOnState as string) ? (c.alarmOnState as DiAlarmState) : undefined,
      alarmSeverity: (DI_ALARM_SEVERITIES as readonly string[]).includes(c.alarmSeverity as string) ? (c.alarmSeverity as DiAlarmSeverity) : undefined,
      alarmMessage: str(c.alarmMessage, CHANNEL_ALARM_MESSAGE_MAX),
    })),
    do: list(r.do).map((c) => {
      const fb = num(c.feedbackDi);
      return compact({ tag: str(c.tag, CHANNEL_TAG_MAX), feedbackDi: fb !== undefined && Number.isInteger(fb) && fb >= 1 ? fb : undefined });
    }),
    ai: list(r.ai).map((c) => {
      const d = num(c.decimals);
      return compact({
        tag: str(c.tag, CHANNEL_TAG_MAX), unit: str(c.unit, CHANNEL_UNIT_MAX),
        inMin: num(c.inMin), inMax: num(c.inMax), outMin: num(c.outMin), outMax: num(c.outMax),
        decimals: d !== undefined && Number.isInteger(d) && d >= 0 && d <= 4 ? d : undefined,
        alarmsEnabled: typeof c.alarmsEnabled === 'boolean' ? c.alarmsEnabled : undefined,
        lowLow: num(c.lowLow), low: num(c.low), high: num(c.high), highHigh: num(c.highHigh),
        deadband: num(c.deadband) !== undefined && (c.deadband as number) >= 0 ? (c.deadband as number) : undefined,
      });
    }),
  };
}

/** "Pump Run (DI1)" when tagged, otherwise "DI1". */
export function channelName(prefix: string, index: number, tag?: string): { tag: string | null; code: string } {
  return { tag: tag?.trim() || null, code: `${prefix}${index + 1}` };
}

export const hasScaling = (c: AiChannel | undefined): c is Required<Pick<AiChannel, 'inMin' | 'inMax' | 'outMin' | 'outMax'>> & AiChannel =>
  !!c && [c.inMin, c.inMax, c.outMin, c.outMax].every((v) => typeof v === 'number' && Number.isFinite(v)) && (c.inMax as number) > (c.inMin as number);

export interface AnalogReading {
  /** Formatted primary value (engineering value when scaled, otherwise volts). */
  text: string | null;
  unit: string;
  /** Raw terminal volts, formatted, when the primary value is scaled. */
  rawText: string | null;
  /** 0–100 position in the configured range, null when unscaled or unknown. */
  pct: number | null;
  /** Reported volts outside the configured input range (value is extrapolated). */
  outOfRange: boolean;
}

/**
 * Engineering value used for trends and alarm limits: the linearly scaled value, or the volts
 * themselves when the channel has no scaling. Same formula as the backend alarm engine
 * (services/controllerAlarmRules.ts scaleAi). Unknown → null (never invented).
 */
export function scaleAiValue(volts: number | null | undefined, c: AiChannel | undefined): number | null {
  if (typeof volts !== 'number' || !Number.isFinite(volts)) return null;
  if (!hasScaling(c)) return volts;
  return c.outMin + ((volts - c.inMin) / (c.inMax - c.inMin)) * (c.outMax - c.outMin);
}

/** Engineering reading for one AI. Never invents a value: unknown volts → text null. */
export function analogReading(volts: number | null | undefined, c: AiChannel | undefined): AnalogReading {
  const known = typeof volts === 'number' && Number.isFinite(volts);
  if (!hasScaling(c)) {
    return { text: known ? (volts as number).toFixed(3) : null, unit: c?.unit?.trim() || 'V', rawText: null, pct: null, outOfRange: false };
  }
  const decimals = typeof c.decimals === 'number' ? c.decimals : 2;
  if (!known) return { text: null, unit: c.unit?.trim() || '', rawText: null, pct: null, outOfRange: false };
  const v = volts as number;
  const frac = (v - c.inMin) / (c.inMax - c.inMin);
  const value = c.outMin + frac * (c.outMax - c.outMin);
  return {
    text: value.toFixed(decimals),
    unit: c.unit?.trim() || '',
    rawText: `${v.toFixed(3)} V`,
    pct: Math.max(0, Math.min(100, frac * 100)),
    outOfRange: v < c.inMin - 1e-9 || v > c.inMax + 1e-9,
  };
}

/**
 * Equipment state for a DO, from the DI that is wired as its feedback. Equipment is shown as
 * running ONLY when that DI is HIGH; the DO's own state is never treated as proof.
 */
export type FeedbackState = 'running' | 'stopped' | 'not-confirmed' | 'running-uncommanded' | 'no-feedback' | 'unknown';

export function doFeedback(doOn: boolean | undefined, di: boolean[] | null | undefined, c: DoChannel | undefined): FeedbackState {
  if (!c?.feedbackDi) return 'no-feedback';
  const fb = di?.[c.feedbackDi - 1];
  if (typeof fb !== 'boolean' || typeof doOn !== 'boolean') return 'unknown';
  if (fb) return doOn ? 'running' : 'running-uncommanded';
  return doOn ? 'not-confirmed' : 'stopped';
}

export const FEEDBACK_LABELS: Record<FeedbackState, { label: string; tone: 'success' | 'neutral' | 'warning' | 'muted' }> = {
  running: { label: 'Running — confirmed', tone: 'success' },
  stopped: { label: 'Stopped', tone: 'neutral' },
  'not-confirmed': { label: 'Output ON — feedback LOW', tone: 'warning' },
  'running-uncommanded': { label: 'Feedback HIGH — output OFF', tone: 'warning' },
  'no-feedback': { label: 'No feedback input configured', tone: 'muted' },
  unknown: { label: 'Feedback unknown', tone: 'muted' },
};

// ─── Edit form ────────────────────────────────────────────────────────────────

export interface ChannelForm {
  di: Array<{ tag: string; onText: string; offText: string; alarmOnState: DiAlarmState; alarmSeverity: string; alarmMessage: string }>;
  do: Array<{ tag: string; feedbackDi: string }>;
  ai: Array<{
    tag: string; unit: string; inMin: string; inMax: string; outMin: string; outMax: string; decimals: string;
    alarmsEnabled: boolean; lowLow: string; low: string; high: string; highHigh: string; deadband: string;
  }>;
}
export type ChannelFormErrors = Record<string, string>;

const s = (v: number | undefined) => (typeof v === 'number' ? String(v) : '');

export function channelsToForm(c: ControllerChannels | undefined, counts: ChannelCounts): ChannelForm {
  return {
    di: Array.from({ length: counts.di }, (_, i) => {
      const d = c?.di[i];
      return {
        tag: d?.tag ?? '', onText: d?.onText ?? '', offText: d?.offText ?? '',
        alarmOnState: d?.alarmOnState ?? 'NONE', alarmSeverity: d?.alarmSeverity ?? '', alarmMessage: d?.alarmMessage ?? '',
      };
    }),
    do: Array.from({ length: counts.do }, (_, i) => ({ tag: c?.do[i]?.tag ?? '', feedbackDi: s(c?.do[i]?.feedbackDi) })),
    ai: Array.from({ length: counts.ai }, (_, i) => {
      const a = c?.ai[i];
      return {
        tag: a?.tag ?? '', unit: a?.unit ?? '', inMin: s(a?.inMin), inMax: s(a?.inMax), outMin: s(a?.outMin), outMax: s(a?.outMax), decimals: s(a?.decimals),
        alarmsEnabled: a?.alarmsEnabled === true, lowLow: s(a?.lowLow), low: s(a?.low), high: s(a?.high), highHigh: s(a?.highHigh), deadband: s(a?.deadband),
      };
    }),
  };
}

const parseNum = (raw: string): number | null | 'invalid' => {
  const t = raw.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : 'invalid';
};

/** Mirrors the backend rules. Keys are "kind.index.field". */
export function validateChannelForm(f: ChannelForm, counts: ChannelCounts): ChannelFormErrors {
  const e: ChannelFormErrors = {};
  const len = (key: string, v: string, max: number) => { if (v.trim().length > max) e[key] = `Maximum ${max} characters.`; };
  f.di.forEach((c, i) => {
    len(`di.${i}.tag`, c.tag, CHANNEL_TAG_MAX); len(`di.${i}.onText`, c.onText, CHANNEL_STATE_TEXT_MAX); len(`di.${i}.offText`, c.offText, CHANNEL_STATE_TEXT_MAX);
    len(`di.${i}.alarmMessage`, c.alarmMessage, CHANNEL_ALARM_MESSAGE_MAX);
    if (!(DI_ALARM_STATES as readonly string[]).includes(c.alarmOnState)) e[`di.${i}.alarmOnState`] = 'Choose None, HIGH or LOW.';
    if (c.alarmSeverity && !(DI_ALARM_SEVERITIES as readonly string[]).includes(c.alarmSeverity)) e[`di.${i}.alarmSeverity`] = 'Choose a severity.';
  });
  f.do.forEach((c, i) => {
    len(`do.${i}.tag`, c.tag, CHANNEL_TAG_MAX);
    const fb = c.feedbackDi.trim();
    if (fb && !(Number.isInteger(Number(fb)) && Number(fb) >= 1 && Number(fb) <= counts.di)) e[`do.${i}.feedbackDi`] = `Choose DI1–DI${counts.di} or none.`;
  });
  f.ai.forEach((c, i) => {
    len(`ai.${i}.tag`, c.tag, CHANNEL_TAG_MAX);
    len(`ai.${i}.unit`, c.unit, CHANNEL_UNIT_MAX);
    const vals = (['inMin', 'inMax', 'outMin', 'outMax'] as const).map((k) => [k, parseNum(c[k])] as const);
    for (const [k, v] of vals) if (v === 'invalid') e[`ai.${i}.${k}`] = 'Enter a number.';
    const given = vals.filter(([, v]) => v !== null).length;
    if (!Object.keys(e).some((k) => k.startsWith(`ai.${i}.`) && k !== `ai.${i}.tag` && k !== `ai.${i}.unit`)) {
      if (given !== 0 && given !== 4) e[`ai.${i}.scaling`] = 'Enter all four scaling values, or leave all four empty.';
      else if (given === 4) {
        const [inMin, inMax, outMin, outMax] = vals.map(([, v]) => v as number);
        if (inMax <= inMin) e[`ai.${i}.scaling`] = 'Input max must be greater than input min.';
        else if (outMax === outMin) e[`ai.${i}.scaling`] = 'Output min and max must differ.';
      }
    }
    const d = c.decimals.trim();
    if (d && !(Number.isInteger(Number(d)) && Number(d) >= 0 && Number(d) <= 4)) e[`ai.${i}.decimals`] = '0–4.';

    // Alarm limits (engineering units): numbers, strictly ascending LL < L < H < HH, deadband ≥ 0.
    const limits = AI_LIMIT_KEYS.map((k) => [k, parseNum(c[k])] as const);
    for (const [k, v] of limits) if (v === 'invalid') e[`ai.${i}.${k}`] = 'Enter a number.';
    const db = parseNum(c.deadband);
    if (db === 'invalid' || (typeof db === 'number' && db < 0)) e[`ai.${i}.deadband`] = 'Zero or more.';
    if (!limits.some(([, v]) => v === 'invalid')) {
      const set = limits.filter(([, v]) => typeof v === 'number') as Array<readonly [AiLimitKey, number]>;
      if (set.some(([, v], k) => k > 0 && v <= set[k - 1][1])) e[`ai.${i}.limits`] = 'Limits must increase: LL < L < H < HH.';
      else if (c.alarmsEnabled && set.length === 0) e[`ai.${i}.limits`] = 'Enter at least one limit, or turn alarms off.';
    }
  });
  return e;
}

/** Request body for PUT /channels. Blank text → '' (backend stores nothing); blank number → null. */
export function buildChannelPayload(f: ChannelForm): Record<string, unknown> {
  const n = (raw: string) => { const v = parseNum(raw); return typeof v === 'number' ? v : null; };
  return {
    di: f.di.map((c) => ({
      tag: c.tag.trim(), onText: c.onText.trim(), offText: c.offText.trim(),
      alarmOnState: c.alarmOnState, alarmSeverity: c.alarmSeverity || null, alarmMessage: c.alarmMessage.trim(),
    })),
    do: f.do.map((c) => ({ tag: c.tag.trim(), feedbackDi: n(c.feedbackDi) })),
    ai: f.ai.map((c) => ({
      tag: c.tag.trim(), unit: c.unit.trim(),
      inMin: n(c.inMin), inMax: n(c.inMax), outMin: n(c.outMin), outMax: n(c.outMax), decimals: n(c.decimals),
      alarmsEnabled: c.alarmsEnabled,
      lowLow: n(c.lowLow), low: n(c.low), high: n(c.high), highHigh: n(c.highHigh), deadband: n(c.deadband),
    })),
  };
}

// ─── Output control gating (UI hint; the backend enforces every rule) ────────

/**
 * Why a DO button is disabled, or null when it may be offered. Mirrors the backend gates:
 * control role, CONTROLLER_COMMANDS_ENABLED, broker link, live telemetry (≤ 6 s).
 */
export function outputControlBlock(p: { canControl: boolean; commandsEnabled: boolean; brokerConnected: boolean; link: string; hasState: boolean }): string | null {
  if (!p.canControl) return 'Your role cannot operate outputs.';
  if (!p.commandsEnabled) return 'Output commands are disabled on this server (CONTROLLER_COMMANDS_ENABLED).';
  if (!p.brokerConnected) return 'The server is not connected to the MQTT broker.';
  if (p.link !== 'live' || !p.hasState) return 'Controls are available only while the controller is live.';
  return null;
}

const OPEN_STATUSES = new Set(['PENDING', 'SENT', 'ACKNOWLEDGED']);

/** The newest command for a channel, if it is still open (awaiting confirmation). */
export function openCommandFor<T extends { channel: string; status: string }>(items: T[], channel: string): T | null {
  const latest = items.find((c) => c.channel === channel);
  return latest && OPEN_STATUSES.has(latest.status) ? latest : null;
}

/** Formats a supply voltage reported in millivolts. */
export const formatSupply = (mv: number | undefined | null): string | null =>
  typeof mv === 'number' && Number.isFinite(mv) ? `${(mv / 1000).toFixed(2)} V` : null;
