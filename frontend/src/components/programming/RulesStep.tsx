'use client';

import { ListChecks, Pencil, Plus, Trash2 } from 'lucide-react';
import {
  DELAY_OPTIONS_MS, MAX_COUNTER_TARGET, MAX_RULES, PlcProject, PlcRule, RULE_KINDS, RuleKind, channelLabel, customPins, defaultRule, describeRule, normalizeRule, projectChannels, ruleError,
} from '@/lib/plcProject';
import { DetailCard } from '@/components/controllers/detail/DetailCard';
import type { RuleDraft, UpdateProject } from '@/components/programming/ControllerProgramming';
import { FIELD, Field, Notice, PRIMARY, SECONDARY } from '@/components/programming/ui';

const delayLabel = (ms: number) => (ms === 0 ? 'No delay' : ms === 500 ? '0.5 seconds' : ms === 1000 ? '1 second' : `${ms / 1000} seconds`);

function RuleEditor({ project, draft, onDraft, onSave }: {
  project: PlcProject; draft: RuleDraft; onDraft: (d: RuleDraft | null) => void; onSave: (rule: PlcRule) => void;
}) {
  const { rule, index } = draft;
  const set = (change: Partial<PlcRule>) => onDraft({ index, rule: { ...rule, ...change } });
  const channels = projectChannels(project);
  const inputs = channels.filter((c) => c.type === 'DI');
  const outputs = channels.filter((c) => c.type === 'DO');
  const memory = rule.kind === 'LATCH' || rule.kind === 'CTU';
  const error = ruleError(project, normalizeRule(rule), index);

  const channelSelect = (label: string, value: string, options: typeof inputs, onPick: (address: string) => void, hint?: string) => (
    <Field label={label} hint={hint}>
      {(f) => (
        <select {...f} className={FIELD} value={value} onChange={(e) => onPick(e.target.value)}>
          {!options.some((c) => c.address === value) && <option value={value}>{value} (not available)</option>}
          {options.map((c) => <option key={c.address} value={c.address}>{channelLabel(project, c.address)}</option>)}
        </select>
      )}
    </Field>
  );

  return (
    <form
      className="space-y-5" aria-label={index < 0 ? 'New rule' : `Edit rule ${index + 1}`}
      onSubmit={(e) => { e.preventDefault(); if (!error) onSave(normalizeRule(rule)); }}
    >
      <Field label="Rule type" hint={RULE_KINDS[rule.kind].help}>
        {(f) => (
          <select {...f} className={FIELD} value={rule.kind} onChange={(e) => {
            const kind = e.target.value as RuleKind;
            set({ kind, targetCount: kind === 'CTU' ? Math.max(1, rule.targetCount) : 0 });
          }}>
            {(Object.keys(RULE_KINDS) as RuleKind[]).map((k) => <option key={k} value={k}>{RULE_KINDS[k].label}</option>)}
          </select>
        )}
      </Field>

      <fieldset className="space-y-3 rounded-lg border border-border/60 p-4">
        <legend className="px-1 text-sm font-semibold text-foreground">When</legend>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {channelSelect('Input', rule.input, inputs, (input) => set({ input }))}
          <Field label="Is">
            {(f) => (
              <select {...f} className={FIELD} value={rule.condition} onChange={(e) => set({ condition: e.target.value as PlcRule['condition'] })}>
                <option value="ON">ON</option><option value="OFF">OFF</option>
              </select>
            )}
          </Field>
          <Field label="Combine with">
            {(f) => (
              <select {...f} className={FIELD} value={rule.logic} onChange={(e) => set({ logic: e.target.value as PlcRule['logic'] })}>
                <option value="SINGLE">Nothing else (SINGLE)</option>
                <option value="AND">AND a second input</option>
                <option value="OR">OR a second input</option>
              </select>
            )}
          </Field>
          {rule.logic !== 'SINGLE' && channelSelect('Second input is ON', rule.input2, inputs, (input2) => set({ input2 }))}
        </div>
      </fieldset>

      <fieldset className="space-y-3 rounded-lg border border-border/60 p-4">
        <legend className="px-1 text-sm font-semibold text-foreground">Then</legend>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {channelSelect('Output', rule.output, outputs, (output) => set({ output }))}
          <Field label="Action">
            {(f) => (
              <select {...f} className={FIELD} value={rule.action} onChange={(e) => set({ action: e.target.value as PlcRule['action'] })}>
                <option value="ON">Turn ON</option><option value="OFF">Keep OFF</option>
              </select>
            )}
          </Field>
          {!memory && (
            <Field label={rule.kind === 'TOF' ? 'Turn off after' : 'Turn on after'}>
              {(f) => (
                <select {...f} className={FIELD} value={rule.delayMs} onChange={(e) => set({ delayMs: Number(e.target.value) })}>
                  {DELAY_OPTIONS_MS.map((ms) => <option key={ms} value={ms}>{delayLabel(ms)}</option>)}
                </select>
              )}
            </Field>
          )}
          {rule.kind === 'CTU' && (
            <Field label="Counter target" hint={`1 to ${MAX_COUNTER_TARGET}`}>
              {(f) => (
                <input {...f} type="number" inputMode="numeric" min={1} max={MAX_COUNTER_TARGET} step={1} className={FIELD}
                  value={rule.targetCount || ''} onChange={(e) => set({ targetCount: Number(e.target.value) })} />
              )}
            </Field>
          )}
          {memory && channelSelect('Reset input', rule.resetInput, inputs, (resetInput) => set({ resetInput }))}
        </div>
      </fieldset>

      {error ? <Notice tone="warning">{error}</Notice> : <Notice tone="info">{describeRule(project, rule)}</Notice>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={PRIMARY} disabled={!!error}>{index < 0 ? 'Add rule' : 'Save changes'}</button>
        <button type="button" className={SECONDARY} onClick={() => onDraft(null)}>Cancel</button>
      </div>
    </form>
  );
}

export function RulesStep({ project, update, draft, onDraft }: {
  project: PlcProject; update: UpdateProject; draft: RuleDraft | null; onDraft: (d: RuleDraft | null) => void;
}) {
  const usedOutputs = new Set(project.rules.map((r) => r.output));
  const freeOutput = projectChannels(project).find((c) => c.type === 'DO' && !usedOutputs.has(c.address));
  const canAdd = project.rules.length < MAX_RULES && !!freeOutput;
  const firstInput = projectChannels(project).find((c) => c.type === 'DI')?.address;
  const whyNot = project.rules.length >= MAX_RULES ? 'The controller holds at most 4 rules.'
    : !projectChannels(project).some((c) => c.type === 'DO') ? 'There is no digital output yet. Set a pin to DO in step 2.'
      : customPins(project) ? 'Every output already has a rule. Set another pin to DO in step 2 for more outputs.'
        : 'Every output already has a rule. Add an I/O module in step 2 for more outputs.';

  const save = (rule: PlcRule) => {
    const index = draft?.index ?? -1;
    update((p) => ({ ...p, rules: index < 0 ? [...p.rules, rule] : p.rules.map((r, i) => (i === index ? rule : r)) }));
    onDraft(null);
  };

  return (
    <div className="space-y-4">
      <DetailCard
        title={`Rules (${project.rules.length} of ${MAX_RULES})`} subtitle="One rule per output." icon={ListChecks} className="surface-card"
        right={!draft && (
          <button type="button" className={PRIMARY} disabled={!canAdd} onClick={() => { if (freeOutput) onDraft({ index: -1, rule: { ...defaultRule(freeOutput.address), ...(firstInput ? { input: firstInput } : {}) } }); }}>
            <Plus className="h-4 w-4" aria-hidden="true" />Add rule
          </button>
        )}
      >
        {!project.rules.length && <p className="text-sm text-muted-foreground">No rules yet. Add one to say when an output should switch on.</p>}
        <ol className="space-y-2">
          {project.rules.map((r, i) => {
            const error = ruleError(project, r, i);
            return (
              <li key={r.output} className={`flex flex-wrap items-start justify-between gap-3 rounded-lg border p-3 ${draft?.index === i ? 'border-brand-500 bg-brand-500/10' : 'border-border/60'}`}>
                <div className="min-w-0 flex-1 basis-64">
                  <p className="text-xs font-semibold text-muted-foreground">Rule {i + 1} · {RULE_KINDS[r.kind].label}</p>
                  <p className="mt-0.5 text-sm text-foreground">{describeRule(project, r)}</p>
                  {error && <p className="mt-1 text-xs font-medium text-red-700 dark:text-red-300">{error}</p>}
                </div>
                <div className="flex gap-2">
                  <button type="button" className={SECONDARY} disabled={!!draft} aria-label={`Edit rule ${i + 1}`} onClick={() => onDraft({ index: i, rule: r })}><Pencil className="h-4 w-4" aria-hidden="true" />Edit</button>
                  <button type="button" className={SECONDARY} disabled={!!draft} aria-label={`Delete rule ${i + 1}`} onClick={() => update((p) => ({ ...p, rules: p.rules.filter((_, x) => x !== i) }))}><Trash2 className="h-4 w-4" aria-hidden="true" />Delete</button>
                </div>
              </li>
            );
          })}
        </ol>
        {!canAdd && !draft && <p className="mt-3 text-sm text-muted-foreground">{whyNot}</p>}
      </DetailCard>
      {draft && (
        <DetailCard title={draft.index < 0 ? 'New rule' : `Edit rule ${draft.index + 1}`} icon={Pencil} className="surface-card">
          <RuleEditor project={project} draft={draft} onDraft={onDraft} onSave={save} />
        </DetailCard>
      )}
    </div>
  );
}
