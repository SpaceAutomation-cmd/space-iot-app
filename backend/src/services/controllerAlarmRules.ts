/**
 * 4G controller process-alarm rules (Phase 2A) — PURE: no database, network, sockets or timers.
 *
 * Rules come from controller.channels (PUT /api/controllers/:id/channels):
 *   - AI: optional lowLow / low / high / highHigh limits + deadband, in ENGINEERING units
 *     (the linearly scaled value; volts when the channel has no scaling). Only evaluated while
 *     alarmsEnabled is true. Each limit is its own alarm condition (HH and H can both be active).
 *   - DI: alarmOnState HIGH | LOW (NONE / absent = no alarm), severity and message.
 *
 * Hysteresis: a limit alarm RAISES as soon as the value reaches the limit (>= high, <= low) and
 * CLEARS only once the value is back past the limit by MORE than the deadband. Between the two the
 * previous state is kept, so a value hovering at the limit cannot make the alarm chatter.
 */
import { AlarmCode, AlarmSeverity, alarmCodeDefinition } from './alarmDomain';
import type { AnalogInputChannel, ControllerChannels, ControllerState, DigitalInputChannel } from './controllerProtocol';

export type AiLimit = 'HH' | 'H' | 'L' | 'LL';
type LimitField = 'highHigh' | 'high' | 'low' | 'lowLow';

export const AI_LIMITS: ReadonlyArray<{ limit: AiLimit; field: LimitField; code: AlarmCode; direction: 'high' | 'low'; label: string }> = [
  { limit: 'HH', field: 'highHigh', code: 'CONTROLLER_AI_HIGH_HIGH', direction: 'high', label: 'High-High' },
  { limit: 'H', field: 'high', code: 'CONTROLLER_AI_HIGH', direction: 'high', label: 'High' },
  { limit: 'L', field: 'low', code: 'CONTROLLER_AI_LOW', direction: 'low', label: 'Low' },
  { limit: 'LL', field: 'lowLow', code: 'CONTROLLER_AI_LOW_LOW', direction: 'low', label: 'Low-Low' },
];

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** All four scaling values present and inMax > inMin (same rule as the UI). */
export function hasScaling(c: AnalogInputChannel | undefined): boolean {
  return !!c && [c.inMin, c.inMax, c.outMin, c.outMax].every(finite) && (c.inMax as number) > (c.inMin as number);
}

/** Engineering value for a reported terminal voltage; volts when unscaled; null when unknown. */
export function scaleAi(volts: unknown, c: AnalogInputChannel | undefined): number | null {
  if (!finite(volts)) return null;
  if (!hasScaling(c)) return volts;
  const ch = c as Required<Pick<AnalogInputChannel, 'inMin' | 'inMax' | 'outMin' | 'outMax'>>;
  return ch.outMin + ((volts - ch.inMin) / (ch.inMax - ch.inMin)) * (ch.outMax - ch.outMin);
}

/** Unit the limits are expressed in: the configured unit when scaled, otherwise volts. */
export const engineeringUnit = (c: AnalogInputChannel | undefined): string =>
  hasScaling(c) ? (c?.unit?.trim() ?? '') : 'V';

/**
 * Hysteresis rule for one limit. `wasActive` is the condition's current state.
 *   high: active when value >= limit; an active alarm stays active while value > limit − deadband.
 *   low:  active when value <= limit; an active alarm stays active while value < limit + deadband.
 */
export function limitConditionActive(value: number, limit: number, direction: 'high' | 'low', deadband: number, wasActive: boolean): boolean {
  const db = finite(deadband) && deadband > 0 ? deadband : 0;
  if (direction === 'high') return value >= limit || (wasActive && value > limit - db);
  return value <= limit || (wasActive && value < limit + db);
}

export interface AlarmRule {
  /** Stable condition key: `${code}:${channel}`. */
  key: string;
  code: AlarmCode;
  channel: string;            // 'AI1' | 'DI3'
  kind: 'ai' | 'di';
  index: number;              // 0-based
  severity: AlarmSeverity;
  tag?: string;
  // AI
  limit?: AiLimit;
  threshold?: number;
  direction?: 'high' | 'low';
  deadband?: number;
  unit?: string;
  decimals?: number;
  // DI
  alarmOnState?: 'HIGH' | 'LOW';
  message?: string;
}

export const ruleKey = (code: AlarmCode, channel: string) => `${code}:${channel}`;

/** Every alarm condition configured on a controller (empty when none). */
export function rulesFromChannels(channels: Partial<ControllerChannels> | null | undefined): AlarmRule[] {
  const rules: AlarmRule[] = [];
  (channels?.ai ?? []).forEach((c: AnalogInputChannel, index) => {
    if (!c || c.alarmsEnabled !== true) return;
    const channel = `AI${index + 1}`;
    for (const l of AI_LIMITS) {
      const threshold = c[l.field];
      if (!finite(threshold)) continue;
      rules.push({
        key: ruleKey(l.code, channel), code: l.code, channel, kind: 'ai', index,
        severity: alarmCodeDefinition(l.code).defaultSeverity,
        ...(c.tag ? { tag: c.tag } : {}),
        limit: l.limit, threshold, direction: l.direction,
        deadband: finite(c.deadband) && c.deadband > 0 ? c.deadband : 0,
        unit: engineeringUnit(c),
        ...(finite(c.decimals) ? { decimals: c.decimals } : {}),
      });
    }
  });
  (channels?.di ?? []).forEach((c: DigitalInputChannel, index) => {
    if (!c || (c.alarmOnState !== 'HIGH' && c.alarmOnState !== 'LOW')) return;
    const channel = `DI${index + 1}`;
    rules.push({
      key: ruleKey('CONTROLLER_DI_ALARM', channel), code: 'CONTROLLER_DI_ALARM', channel, kind: 'di', index,
      severity: (c.alarmSeverity as AlarmSeverity | undefined) ?? alarmCodeDefinition('CONTROLLER_DI_ALARM').defaultSeverity,
      ...(c.tag ? { tag: c.tag } : {}),
      alarmOnState: c.alarmOnState,
      ...(c.alarmMessage ? { message: c.alarmMessage } : {}),
    });
  });
  return rules;
}

export interface RuleEvaluation {
  rule: AlarmRule;
  /** New condition state; null = value not reported → leave the condition unchanged. */
  active: boolean | null;
  /** Engineering value (AI) or input state (DI) that was evaluated. */
  value: number | boolean | null;
}

/** Evaluate every rule against one telemetry state. */
export function evaluateRules(
  rules: AlarmRule[],
  state: Pick<ControllerState, 'di' | 'aiV'>,
  channels: Partial<ControllerChannels> | null | undefined,
  wasActive: (key: string) => boolean,
): RuleEvaluation[] {
  return rules.map((rule) => {
    if (rule.kind === 'ai') {
      const value = scaleAi(state.aiV?.[rule.index], channels?.ai?.[rule.index]);
      if (value === null) return { rule, active: null, value: null };
      return {
        rule, value,
        active: limitConditionActive(value, rule.threshold as number, rule.direction as 'high' | 'low', rule.deadband ?? 0, wasActive(rule.key)),
      };
    }
    const v = state.di?.[rule.index];
    if (typeof v !== 'boolean') return { rule, active: null, value: null };
    return { rule, value: v, active: rule.alarmOnState === 'HIGH' ? v : !v };
  });
}

/** Human message stored with the alarm (never includes secrets or user data). */
export function alarmMessage(rule: AlarmRule, value: number | boolean | null): string {
  const name = rule.tag ? `${rule.tag} (${rule.channel})` : rule.channel;
  if (rule.kind === 'di') return rule.message ?? `${name} is ${rule.alarmOnState}`;
  const d = rule.decimals ?? 2;
  const unit = rule.unit ? ` ${rule.unit}` : '';
  const label = AI_LIMITS.find((l) => l.limit === rule.limit)?.label ?? rule.limit;
  const op = rule.direction === 'high' ? '≥' : '≤';
  const v = typeof value === 'number' ? `${value.toFixed(d)}${unit}` : 'value unknown';
  return `${name} ${label} alarm: ${v} ${op} ${(rule.threshold as number).toFixed(d)}${unit}`;
}
