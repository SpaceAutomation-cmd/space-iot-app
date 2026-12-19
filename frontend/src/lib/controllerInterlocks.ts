/**
 * 4G controller DO interlocks & permissives (Phase 2C) — PURE helpers (no React, store or fetch).
 *
 * Mirrors backend services/controllerInterlocks.ts. The UI uses it only to SHOW which rules would
 * block a DO action right now and to edit rules; the backend evaluates every command again,
 * immediately before publishing, and refuses with 409 INTERLOCK_BLOCKED. Unknown inputs block
 * (fail-safe) on both sides.
 */
import { scaleAiValue, hasScaling, type AiChannel, type ControllerChannels } from './controllerChannels';

/** DO1–DO16 (the protocol limit); a rule may only target a DO the controller has (checked against its I/O counts). */
export const INTERLOCK_TARGETS = ['DO1', 'DO2', 'DO3', 'DO4', 'DO5', 'DO6', 'DO7', 'DO8', 'DO9', 'DO10', 'DO11', 'DO12', 'DO13', 'DO14', 'DO15', 'DO16'] as const;
export const INTERLOCK_ACTIONS = ['ON', 'OFF', 'BOTH'] as const;
export const INTERLOCK_TYPES = ['INTERLOCK', 'PERMISSIVE'] as const;
export const AI_OPERATORS = ['<', '<=', '>', '>='] as const;
export const INTERLOCK_REASON_MAX = 160;
export const MAX_INTERLOCKS = 32;

/** Mirrors backend INTERLOCK_CONFIG_ROLES / ENGINEERING_ROLES. */
export const INTERLOCK_CONFIG_ROLES = ['super_admin', 'admin', 'engineer'] as const;
export const canConfigureInterlocks = (role: string | null | undefined): boolean =>
  !!role && (INTERLOCK_CONFIG_ROLES as readonly string[]).includes(role);

export type InterlockAction = (typeof INTERLOCK_ACTIONS)[number];
export type InterlockType = (typeof INTERLOCK_TYPES)[number];
export type AiOperator = (typeof AI_OPERATORS)[number];
export type InterlockCondition =
  | { source: 'DI'; channel: string; state: 'HIGH' | 'LOW' }
  | { source: 'AI'; channel: string; operator: AiOperator; value: number }
  | { source: 'CRITICAL_ALARM' };
export interface InterlockRule {
  id: string; target: string; action: InterlockAction; type: InterlockType;
  condition: InterlockCondition; reason: string; enabled: boolean;
}
export interface InterlockHit {
  id: string; target: string; action: string; type: string; reason: string;
  condition: string; observed: string; failSafe: boolean;
}
export interface InterlockContext {
  /** Latest telemetry while LIVE; null otherwise (every sensor rule then blocks, like the backend). */
  state: { di?: boolean[] | null; aiV?: number[] | null } | null;
  channels?: Partial<ControllerChannels> | null;
  /** null = unknown (alarms not loaded) → CRITICAL_ALARM rules show as blocking. */
  hasActiveCriticalAlarm: boolean | null;
}

const has = (list: readonly string[], v: unknown): v is string => typeof v === 'string' && list.includes(v);

/** Safe copy of API rules; anything malformed is dropped. */
export function pickInterlocks(raw: unknown): InterlockRule[] {
  if (!Array.isArray(raw)) return [];
  const out: InterlockRule[] = [];
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue;
    const x = r as Record<string, any>;
    const c = x.condition ?? {};
    let condition: InterlockCondition | null = null;
    if (c.source === 'DI' && /^DI\d{1,2}$/.test(c.channel) && (c.state === 'HIGH' || c.state === 'LOW')) condition = { source: 'DI', channel: c.channel, state: c.state };
    else if (c.source === 'AI' && /^AI\d{1,2}$/.test(c.channel) && has(AI_OPERATORS, c.operator) && typeof c.value === 'number' && Number.isFinite(c.value)) {
      condition = { source: 'AI', channel: c.channel, operator: c.operator as AiOperator, value: c.value };
    } else if (c.source === 'CRITICAL_ALARM') condition = { source: 'CRITICAL_ALARM' };
    if (!condition || typeof x.id !== 'string' || !has(INTERLOCK_TARGETS, x.target) || !has(INTERLOCK_ACTIONS, x.action)) continue;
    out.push({
      id: x.id, target: x.target, action: x.action as InterlockAction, type: x.type === 'PERMISSIVE' ? 'PERMISSIVE' : 'INTERLOCK',
      condition, reason: typeof x.reason === 'string' ? x.reason.slice(0, INTERLOCK_REASON_MAX) : '', enabled: x.enabled !== false,
    });
  }
  return out;
}

const idx = (channel: string) => Number(channel.slice(2)) - 1;
const fmt = (v: number) => (Math.abs(v) >= 100 ? v.toFixed(1) : v.toFixed(2)).replace(/\.?0+$/, '') || '0';
const unitOf = (c: AiChannel | undefined) => (hasScaling(c) ? c.unit?.trim() ?? '' : 'V');

export function describeCondition(c: InterlockCondition, channels?: Partial<ControllerChannels> | null): string {
  if (c.source === 'CRITICAL_ALARM') return 'an active CRITICAL alarm';
  if (c.source === 'DI') {
    const tag = channels?.di?.[idx(c.channel)]?.tag;
    return `${c.channel}${tag ? ` ${tag}` : ''} is ${c.state}`;
  }
  const ai = channels?.ai?.[idx(c.channel)];
  const unit = unitOf(ai);
  return `${c.channel}${ai?.tag ? ` ${ai.tag}` : ''} ${c.operator} ${fmt(c.value)}${unit ? ` ${unit}` : ''}`;
}

/** "Block ON while …" / "Allow ON only while …". */
export function describeRule(r: InterlockRule, channels?: Partial<ControllerChannels> | null): string {
  const action = r.action === 'BOTH' ? 'ON/OFF' : r.action;
  return r.type === 'PERMISSIVE'
    ? `Allow ${r.target} ${action} only while ${describeCondition(r.condition, channels)}`
    : `Block ${r.target} ${action} while ${describeCondition(r.condition, channels)}`;
}

function conditionValue(c: InterlockCondition, ctx: InterlockContext): { value: boolean | null; observed: string } {
  if (c.source === 'CRITICAL_ALARM') {
    const v = ctx.hasActiveCriticalAlarm;
    return { value: v, observed: v === null ? 'alarm state unavailable' : v ? 'active CRITICAL alarm' : 'no active CRITICAL alarm' };
  }
  if (!ctx.state) return { value: null, observed: 'no live telemetry' };
  if (c.source === 'DI') {
    const v = ctx.state.di?.[idx(c.channel)];
    if (typeof v !== 'boolean') return { value: null, observed: `${c.channel} not reported` };
    return { value: c.state === 'HIGH' ? v : !v, observed: v ? 'HIGH' : 'LOW' };
  }
  const ai = ctx.channels?.ai?.[idx(c.channel)];
  const value = scaleAiValue(ctx.state.aiV?.[idx(c.channel)], ai);
  if (value === null) return { value: null, observed: `${c.channel} not reported` };
  const unit = unitOf(ai);
  const observed = `${fmt(value)}${unit ? ` ${unit}` : ''}`;
  const t = c.value;
  return { value: c.operator === '<' ? value < t : c.operator === '<=' ? value <= t : c.operator === '>' ? value > t : value >= t, observed };
}

/** Enabled rules that would block `target` → ON/OFF right now. Same rules as the backend. */
export function evaluateInterlocks(rules: InterlockRule[] | undefined, target: string, turnOn: boolean, ctx: InterlockContext): InterlockHit[] {
  const hits: InterlockHit[] = [];
  for (const r of rules ?? []) {
    if (!r.enabled || r.target !== target || !(r.action === 'BOTH' || r.action === (turnOn ? 'ON' : 'OFF'))) continue;
    const { value, observed } = conditionValue(r.condition, ctx);
    const failSafe = value === null;
    if (!failSafe && (r.type === 'INTERLOCK' ? value === false : value === true)) continue;
    hits.push({ id: r.id, target: r.target, action: r.action, type: r.type, reason: r.reason, condition: describeCondition(r.condition, ctx.channels), observed, failSafe });
  }
  return hits;
}

/** Interlock hits from a 409 INTERLOCK_BLOCKED response body (defensive parse). */
export function hitsFromError(body: unknown): InterlockHit[] {
  const list = (body as { interlocks?: unknown })?.interlocks;
  if (!Array.isArray(list)) return [];
  return list.filter((h): h is Record<string, unknown> => !!h && typeof h === 'object').map((h) => ({
    id: String(h.id ?? ''), target: String(h.target ?? ''), action: String(h.action ?? ''), type: String(h.type ?? ''),
    reason: String(h.reason ?? '').slice(0, INTERLOCK_REASON_MAX), condition: String(h.condition ?? ''), observed: String(h.observed ?? ''),
    failSafe: h.failSafe === true,
  }));
}

// ─── Editor form ──────────────────────────────────────────────────────────────

export interface RuleForm {
  id: string; target: string; action: InterlockAction; type: InterlockType; source: 'DI' | 'AI' | 'CRITICAL_ALARM';
  channel: string; state: 'HIGH' | 'LOW'; operator: AiOperator; value: string; reason: string; enabled: boolean;
}

export const newRuleForm = (): RuleForm => ({
  id: '', target: 'DO1', action: 'ON', type: 'INTERLOCK', source: 'AI', channel: 'AI1', state: 'HIGH', operator: '<', value: '', reason: '', enabled: true,
});

export function ruleToForm(r: InterlockRule): RuleForm {
  const f = { ...newRuleForm(), id: r.id, target: r.target, action: r.action, type: r.type, reason: r.reason, enabled: r.enabled, source: r.condition.source };
  if (r.condition.source === 'DI') return { ...f, channel: r.condition.channel, state: r.condition.state };
  if (r.condition.source === 'AI') return { ...f, channel: r.condition.channel, operator: r.condition.operator, value: String(r.condition.value) };
  return { ...f, channel: '' };
}

export type RuleErrors = Partial<Record<'target' | 'channel' | 'value' | 'reason', string>>;

export function validateRuleForm(f: RuleForm, io: { di: number; do: number; ai: number }): RuleErrors {
  const e: RuleErrors = {};
  if (!/^DO\d$/.test(f.target) || Number(f.target.slice(2)) > io.do) e.target = `Choose DO1–DO${io.do}.`;
  if (f.source === 'DI' && !(/^DI\d{1,2}$/.test(f.channel) && Number(f.channel.slice(2)) <= io.di)) e.channel = `Choose DI1–DI${io.di}.`;
  if (f.source === 'AI') {
    if (!(/^AI\d{1,2}$/.test(f.channel) && Number(f.channel.slice(2)) <= io.ai)) e.channel = `Choose AI1–AI${io.ai}.`;
    const n = Number(f.value.trim());
    if (!f.value.trim() || !Number.isFinite(n)) e.value = 'Enter a number.';
  }
  if (!f.reason.trim()) e.reason = 'Explain why (shown to operators when it blocks).';
  else if (f.reason.trim().length > INTERLOCK_REASON_MAX) e.reason = `Maximum ${INTERLOCK_REASON_MAX} characters.`;
  return e;
}

export function formToRule(f: RuleForm): Record<string, unknown> {
  const condition = f.source === 'DI' ? { source: 'DI', channel: f.channel, state: f.state }
    : f.source === 'AI' ? { source: 'AI', channel: f.channel, operator: f.operator, value: Number(f.value.trim()) }
      : { source: 'CRITICAL_ALARM' };
  return { ...(f.id ? { id: f.id } : {}), target: f.target, action: f.action, type: f.type, condition, reason: f.reason.trim(), enabled: f.enabled };
}
