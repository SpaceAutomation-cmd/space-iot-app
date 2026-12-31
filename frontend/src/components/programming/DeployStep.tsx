'use client';

import { useState } from 'react';
import { CheckCircle2, Circle, Play, Square, Terminal, Upload } from 'lucide-react';
import type { PlcSerial } from '@/hooks/usePlcSerial';
import { CpuProgram, UnusedPinsConfirmation, confirmUnusedPins, isFresh, programMatches, readIds, readProgram, uploadChecks, uploadProgram } from '@/lib/plcSerial';
import { PlcProject, cpuPinProblem, describeRule, isDeployed, normalizeRule, pinList, programError, unusedFirmwarePins } from '@/lib/plcProject';
import { hardwareCapabilities, hardwareOf } from '@/lib/plcHardware';
import { DetailCard } from '@/components/controllers/detail/DetailCard';
import type { ProgrammingMode, UpdateProject } from '@/components/programming/ControllerProgramming';
import { ConfirmRequest, DANGER, Notice, NoticeTone, PRIMARY, SECONDARY } from '@/components/programming/ui';
import { RuleMonitor } from '@/components/programming/RuleMonitor';

const text = (e: unknown) => (e instanceof Error ? e.message : 'Unknown error.');

function UsbUpload({ serial, now, project, update, hasDraft, canProgram, onConfirm }: {
  serial: PlcSerial; now: number; project: PlcProject; update: UpdateProject; hasDraft: boolean; canProgram: boolean; onConfirm: (r: ConfirmRequest) => void;
}) {
  const [progress, setProgress] = useState<string | null>(null);
  const [result, setResult] = useState<{ tone: NoticeTone; text: string } | null>(null);
  const [cpuProgram, setCpuProgram] = useState<(CpuProgram & { cpuId: string }) | null>(null);
  const [confirmed, setConfirmed] = useState<UnusedPinsConfirmation | null>(null);
  const t = serial.telemetry;
  const connected = serial.status === 'connected';
  const live = connected && isFresh(t.at, now);
  const checks = uploadChecks(project, t, connected, now, confirmed);
  const unused = pinList(unusedFirmwarePins(project));
  if (hasDraft) checks[0] = { ...checks[0], ok: false, hint: 'Add or cancel the rule you are editing in step 3.' };
  const ready = checks.every((c) => c.ok);
  const matches = cpuProgram ? programMatches(cpuProgram.rules, project.rules) : false;

  const upload = async () => {
    setResult(null);
    setCpuProgram(null);
    const sent = project;
    try {
      const done = await serial.run((link) => uploadProgram(link, sent, setProgress, confirmed));
      update((p) => ({ ...p, deployment: { cpuId: done.cpuId, program: sent.rules.map(normalizeRule), verifiedAt: new Date().toISOString() } }));
      setResult({ tone: 'success', text: 'Uploaded and verified: the controller returned exactly these rules. It is still stopped. Save the project to keep this record.' });
    } catch (e) {
      setResult({ tone: 'error', text: `Upload not verified. ${text(e)} Read the controller program before you try again.` });
    } finally {
      setProgress(null);
    }
  };

  const read = async () => {
    setResult(null);
    try {
      setCpuProgram(await serial.run(async (link) => {
        const { cpuId } = await readIds(link, false);
        return { ...(await readProgram(link)), cpuId };
      }));
    } catch (e) {
      setCpuProgram(null);
      setResult({ tone: 'warning', text: text(e) });
    }
  };

  const copyCpuRules = () => {
    if (!cpuProgram) return;
    const { rules, hash, cpuId } = cpuProgram;
    update((p) => ({ ...p, rules: rules.map(normalizeRule), programImport: { source: 'CPU', cpuId, programHash: hash, importedAt: new Date().toISOString() } }));
    setResult({ tone: 'success', text: `Copied ${rules.length} rule${rules.length === 1 ? '' : 's'} from the controller into the project.` });
  };

  const send = (command: string) => { setResult(null); serial.send(command).catch((e) => setResult({ tone: 'error', text: text(e) })); };

  return (
    <DetailCard title="Upload to controller" subtitle="Test on a bench first. This is not a safety controller." icon={Upload} className="surface-card">
      <div className="space-y-4">
        <ul className="grid gap-2 sm:grid-cols-2">
          {checks.map((c) => (
            <li key={c.key} className="flex items-start gap-2 text-sm">
              {c.ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700 dark:text-emerald-300" aria-hidden="true" /> : <Circle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700 dark:text-amber-300" aria-hidden="true" />}
              <span><span className="font-medium text-foreground">{c.label}</span><span className="sr-only">{c.ok ? ': ready' : ': not ready'}</span>
                {!c.ok && <span className="block text-xs text-muted-foreground">{c.hint}</span>}</span>
            </li>
          ))}
        </ul>

        {unused && canProgram && (
          <label className="flex items-start gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-foreground">
            <input type="checkbox" className="mt-1 h-4 w-4 shrink-0 accent-brand-600" disabled={!connected || !t.cpuId || serial.busy}
              checked={checks.some((c) => c.key === 'unused' && c.ok)}
              onChange={(e) => setConfirmed(e.target.checked && t.cpuId ? confirmUnusedPins(project, t.cpuId) : null)} />
            <span>I checked the wiring: nothing is connected to {unused}. The rule firmware operates these pins although my pinout leaves them unused.</span>
          </label>
        )}

        {!canProgram && <Notice tone="info">Your role can edit projects and watch the controller, but not upload or start a program.</Notice>}

        <div className="flex flex-wrap gap-2">
          <button type="button" className={PRIMARY} disabled={!ready || !canProgram || serial.busy} onClick={() => onConfirm({
            title: `Upload ${project.rules.length} rule${project.rules.length === 1 ? '' : 's'} to the controller?`,
            body: `This replaces the program stored on the controller with CPU ID ${t.cpuId ?? '—'}. The controller stays stopped until you press RUN.`,
            action: 'Upload and verify', onConfirm: () => { void upload(); },
          })}>
            <Upload className="h-4 w-4" aria-hidden="true" />{progress ? 'Uploading…' : 'Upload and verify'}
          </button>
          <button type="button" className={SECONDARY} disabled={!connected || serial.busy} onClick={() => { void read(); }}>Read and compare controller program</button>
          <button type="button" className={SECONDARY} disabled={!live || t.mode !== 'STOP' || !canProgram || serial.busy} onClick={() => onConfirm({
            title: 'Start the program on the controller?',
            body: `${isDeployed(project) && project.deployment?.cpuId === t.cpuId ? 'The controller will run the rules verified for this project.' : 'These project rules have not been verified on this controller. It will run whatever program it has stored.'} Outputs may switch on at once: make sure the equipment is safe.${unused ? ` The rule firmware also operates ${unused}: nothing may be wired there.` : ''}`,
            action: 'RUN', danger: true, onConfirm: () => send('RUN'),
          })}>
            <Play className="h-4 w-4" aria-hidden="true" />RUN
          </button>
          <button type="button" className={DANGER} disabled={!connected} onClick={() => send('STOP')}><Square className="h-4 w-4" aria-hidden="true" />STOP</button>
        </div>

        {progress && <Notice tone="info">{progress}…</Notice>}
        {result && <Notice tone={result.tone}>{result.text}</Notice>}
        {cpuProgram && (
          <div className="space-y-3 rounded-lg border border-border/60 p-4">
            <p className="text-sm font-semibold text-foreground">{matches ? 'The controller program matches this project.' : 'The controller program differs from this project.'}</p>
            <ol className="list-decimal space-y-1 pl-5 text-sm text-foreground">{cpuProgram.rules.map((r) => <li key={r.output}>{describeRule(project, r)}</li>)}</ol>
            {!matches && !hasDraft && (
              <button type="button" className={SECONDARY} onClick={() => (project.rules.length
                ? onConfirm({ title: 'Replace the project rules?', body: `The ${project.rules.length} rule(s) in this project will be replaced by the controller’s.`, action: 'Replace rules', danger: true, onConfirm: copyCpuRules })
                : copyCpuRules())}>Copy controller rules into the project</button>
            )}
          </div>
        )}
        <details className="rounded-lg border border-border/60">
          <summary className="flex cursor-pointer items-center gap-2 p-3 text-sm font-medium text-foreground"><Terminal className="h-4 w-4" aria-hidden="true" />Serial messages</summary>
          <pre className="max-h-64 overflow-auto border-t border-border/60 bg-secondary/40 p-3 font-mono text-xs text-foreground">{serial.log.join('\n') || 'No messages yet.'}</pre>
        </details>
      </div>
    </DetailCard>
  );
}

export function DeployStep({ mode, serial, now, project, update, hasDraft, canProgram, controllerId, onConfirm, onStep }: {
  mode: ProgrammingMode; serial: PlcSerial; now: number; project: PlcProject; update: UpdateProject; hasDraft: boolean;
  canProgram: boolean; controllerId: string; onConfirm: (r: ConfirmRequest) => void; onStep: (step: number) => void;
}) {
  const problem = programError(project);
  const canUpload = hardwareCapabilities(hardwareOf(project)).usbUpload;
  const pins = canUpload ? cpuPinProblem(project) : null;
  return (
    <div className="space-y-4">
      {mode === 'usb' || serial.status === 'connected' ? (
        <UsbUpload serial={serial} now={now} project={project} update={update} hasDraft={hasDraft} canProgram={canProgram} onConfirm={onConfirm} />
      ) : (
        <DetailCard title="Check the project" icon={Upload} className="surface-card">
          <div className="space-y-3">
            {problem || hasDraft
              ? <Notice tone="warning">{hasDraft ? 'You are still editing a rule in step 3.' : problem}</Notice>
              : <Notice tone="success">The rules are complete. {pins ? `Save the .wcplc file to keep them. They cannot be uploaded: ${pins}` : canUpload ? 'Save the .wcplc file and open it on a computer connected to the controller to upload.' : 'Save the .wcplc file to keep them.'}</Notice>}
            {(problem || hasDraft) && <button type="button" className={SECONDARY} onClick={() => onStep(2)}>Go to rules</button>}
          </div>
        </DetailCard>
      )}
      <RuleMonitor serial={serial} now={now} project={project} controllerId={controllerId} />
    </div>
  );
}
