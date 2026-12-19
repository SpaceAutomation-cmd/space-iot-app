/**
 * 4G controller DO interlocks & permissives (Phase 2C) — PURE: no database, network or timers.
 *
 * A rule guards one digital output (DO1–DO4) for ON, OFF or BOTH requests:
 *   - INTERLOCK:  the request is BLOCKED while the condition is TRUE
 *                 ("block DO1 ON while AI1 Tank Level < 15 %");
 *   - PERMISSIVE: the request is ALLOWED only while the condition is TRUE
 *                 ("allow DO2 ON only while DI3 Valve Open is HIGH").
 * Conditions: a DI state (HIGH / LOW), an AI value in ENGINEERING units (scaled exactly like the
 * dashboard and the alarm engine; volts when unscaled) compared with <, <=, >, >=, or "the
 * controller has an active CRITICAL alarm".
 *
 * Fail-safe: when the value a rule needs is unknown (no fresh telemetry, channel not reported,
 * alarm state could not be read) the rule BLOCKS, whatever its type. There is no bypass.
 */
import { scaleAi, engineeringUnit } from './controllerAlarmRules';
import type { AnalogInputChannel, ControllerChannels } from './controllerProtocol';

/** DO1–DO16 (the protocol limit); a rule may only target a DO the controller has (checked against its I/O counts). */
export const INTERLOCK_TARGETS = ['DO1', 'DO2', 'DO3', 'DO4', 'DO5', 'DO6', 'DO7', 'DO8', 'DO9', 'DO10', 'DO11', 'DO12', 'DO13', 'DO14', 'DO15', 'DO16'] as const;
export const INTERLOCK_ACTIONS = ['ON', 'OFF', 'BOTH'] as const;
export const INTERLOCK_TYPES = ['INTERLOCK', 'PERMISSIVE'] as const;
export const INTERLOCK_SOURCES = ['DI', 'AI', 'CRITICAL_ALARM'] as const;
export const AI_OPERATORS = ['<', '<=', '>', '>='] as const;
export const INTERLOCK_REASON_MAX = 160;
export const MAX_INTERLOCKS = 32;
export const INTERLOCK_ID_REGEX = /^[A-Za-z0-9-]{8,64}$/;

export type InterlockTarget = (typeof INTERLOCK_TARGETS)[number];
export type InterlockAction = (typeof INTERLOCK_ACTIONS)[number];
export type InterlockType = (typeof INTERLOCK_TYPES)[number];
export type AiOperator = (typeof AI_OPERATORS)[number];

export type InterlockCondition =
  | { source: 'DI'; channel: string; state: 'HIGH' | 'LOW' }
  | { source: 'AI'; channel: string; operator: AiOperator; value: number }
  | { source: 'CRITICAL_ALARM' };

export interface InterlockRule {
  id: string;
  target: InterlockTarget;
  action: InterlockAction;
  type: InterlockType;
  condition: InterlockCondition;
  reason: string;
  enabled: boolean;
}

export interface InterlockContext {
  /** Latest FRESH telemetry; null when there is none (every sensor rule then fails safe). */
  state: { di?: boolean[]; aiV?: number[] } | null;
  channels?: Partial<ControllerChannels> | null;
  /** true / false, or null when the alarm state could not be determined (fails safe). */
  hasActiveCriticalAlarm: boolean | null;
}

export interface InterlockHit {
  id: string;
  target: InterlockTarget;
  action: InterlockAction;
  type: InterlockType;
  reason: string;
  /** Human-readable condition, e.g. "AI1 Tank Level < 15 %". */
  condition: string;
  /** Observed value, e.g. "12.4 %", "HIGH", "unavailable". */
  observed: string;
  /** Blocked because the needed value was unknown (not because the condition evaluated). */
  failSafe: boolean;
}

const idx = (channel: string) => Number(channel.slice(2)) - 1;
const fmt = (v: number) => (Math.abs(v) >= 100 ? v.toFixed(1) : v.toFixed(2)).replace(/\.?0+$/, '') || '0';

/** "AI1 Tank Level < 15 %" / "DI2 Pump Trip is HIGH" / "an active CRITICAL alarm". */
export function describeCondition(c: InterlockCondition, channels?: Partial<ControllerChannels> | null): string {
  if (c.source === 'CRITICAL_ALARM') return 'an active CRITICAL alarm';
  if (c.source === 'DI') {
    const tag = channels?.di?.[idx(c.channel)]?.tag;
    return `${c.channel}${tag ? ` ${tag}` : ''} is ${c.state}`;
  }
  const ai: AnalogInputChannel | undefined = channels?.ai?.[idx(c.channel)];
  const unit = engineeringUnit(ai);
  return `${c.channel}${ai?.tag ? ` ${ai.tag}` : ''} ${c.operator} ${fmt(c.value)}${unit ? ` ${unit}` : ''}`;
}

/** Condition truth: true / false, or null when the value is unknown (fail-safe). */
export function conditionValue(c: InterlockCondition, ctx: InterlockContext): { value: boolean | null; observed: string } {
  if (c.source === 'CRITICAL_ALARM') {
    const v = ctx.hasActiveCriticalAlarm;
    return { value: v, observed: v === null ? 'alarm state unavailable' : v ? 'active CRITICAL alarm' : 'no active CRITICAL alarm' };
  }
  if (!ctx.state) return { value: null, observed: 'no fresh telemetry' };
  if (c.source === 'DI') {
    const v = ctx.state.di?.[idx(c.channel)];
    if (typeof v !== 'boolean') return { value: null, observed: `${c.channel} not reported` };
    return { value: c.state === 'HIGH' ? v : !v, observed: v ? 'HIGH' : 'LOW' };
  }
  const ai = ctx.channels?.ai?.[idx(c.channel)];
  const value = scaleAi(ctx.state.aiV?.[idx(c.channel)], ai);
  if (value === null) return { value: null, observed: `${c.channel} not reported` };
  const unit = engineeringUnit(ai);
  const observed = `${fmt(value)}${unit ? ` ${unit}` : ''}`;
  switch (c.operator) {
    case '<': return { value: value < c.value, observed };
    case '<=': return { value: value <= c.value, observed };
    case '>': return { value: value > c.value, observed };
    case '>=': return { value: value >= c.value, observed };
  }
  return { value: null, observed: 'unknown operator' };
}

export const ruleApplies = (r: InterlockRule, target: string, turnOn: boolean): boolean =>
  r.enabled && r.target === target && (r.action === 'BOTH' || r.action === (turnOn ? 'ON' : 'OFF'));

/** Every enabled rule that blocks `target` → ON/OFF in this context. Empty = allowed. */
export function evaluateInterlocks(rules: InterlockRule[] | null | undefined, target: string, turnOn: boolean, ctx: InterlockContext): InterlockHit[] {
  const hits: InterlockHit[] = [];
  for (const r of rules ?? []) {
    if (!ruleApplies(r, target, turnOn)) continue;
    const { value, observed } = conditionValue(r.condition, ctx);
    const failSafe = value === null;
    const blocked = failSafe || (r.type === 'INTERLOCK' ? value === true : value === false);
    if (!blocked) continue;
    hits.push({
      id: r.id, target: r.target, action: r.action, type: r.type, reason: r.reason,
      condition: describeCondition(r.condition, ctx.channels), observed, failSafe,
    });
  }
  return hits;
}

/** Plain copy of stored rules (Mongoose subdocuments → objects), dropping anything malformed. */
export function normalizeRules(raw: unknown): InterlockRule[] {
  if (!Array.isArray(raw)) return [];
  const plain = JSON.parse(JSON.stringify(raw)) as any[];
  return plain.filter((r) =>
    r && typeof r.id === 'string' && (INTERLOCK_TARGETS as readonly string[]).includes(r.target)
    && (INTERLOCK_ACTIONS as readonly string[]).includes(r.action) && r.condition && (INTERLOCK_SOURCES as readonly string[]).includes(r.condition.source),
  ).map((r) => ({
    id: r.id, target: r.target, action: r.action, type: r.type === 'PERMISSIVE' ? 'PERMISSIVE' : 'INTERLOCK',
    reason: String(r.reason ?? ''), enabled: r.enabled !== false,
    condition: r.condition.source === 'DI' ? { source: 'DI', channel: r.condition.channel, state: r.condition.state === 'LOW' ? 'LOW' : 'HIGH' }
      : r.condition.source === 'AI' ? { source: 'AI', channel: r.condition.channel, operator: r.condition.operator, value: Number(r.condition.value) }
        : { source: 'CRITICAL_ALARM' },
  }));
}

export const needsAlarmState = (rules: InterlockRule[]) => rules.some((r) => r.enabled && r.condition.source === 'CRITICAL_ALARM');
