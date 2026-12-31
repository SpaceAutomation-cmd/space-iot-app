'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { ArrowLeft, ArrowRight, Check, Download, FilePlus2, FolderOpen, Save } from 'lucide-react';
import type { AppDispatch, RootState } from '@/store/store';
import { fetchControllers } from '@/store/slices/controllerSlice';
import { useRole } from '@/hooks/useRole';
import { usePlcSerial } from '@/hooks/usePlcSerial';
import { useMonotonicNow } from '@/hooks/useMonotonicNow';
import { canManageControllers } from '@/lib/controllerRegistry';
import {
  MAX_PROJECT_BYTES, NAME_MAX, PlcProject, PlcRule, bomCsv, emptyProject, isDeployed, parseProject, programError, safeFileName, serializeProject,
} from '@/lib/plcProject';
import { hardwareCapabilities, hardwareOf, variantOf } from '@/lib/plcHardware';
import { ControllerLiveBridge } from '@/components/dashboard/ControllerLiveBridge';
import { ConfirmDialog, ConfirmRequest, FIELD, Field, Notice, NoticeTone, PRIMARY, SECONDARY } from '@/components/programming/ui';
import { ConnectStep } from '@/components/programming/ConnectStep';
import { IoStep } from '@/components/programming/IoStep';
import { RulesStep } from '@/components/programming/RulesStep';
import { DeployStep } from '@/components/programming/DeployStep';

export type ProgrammingMode = 'usb' | 'remote';
export interface RuleDraft { index: number; rule: PlcRule }
export type UpdateProject = (change: (p: PlcProject) => PlcProject) => void;

const STEPS = [
  { title: 'Controller & mode', hint: 'What you are programming' },
  { title: 'I/O & tags', hint: 'Pins, modules and names' },
  { title: 'Logic rules', hint: 'What switches each output' },
  { title: 'Upload & monitor', hint: 'Send, verify and watch' },
];

/** The draft survives moving to another screen in this tab. It is per user and never leaves the browser. */
const draftKey = (userId: string) => `spaceiot_plc_draft:${userId}`;

function saveFile(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export function ControllerProgramming() {
  const dispatch = useDispatch<AppDispatch>();
  const userId = useSelector((s: RootState) => s.auth.user?._id ?? 'local');
  const { role } = useRole();
  const canProgram = canManageControllers(role);
  const serial = usePlcSerial();
  const now = useMonotonicNow(1_000);

  const [step, setStep] = useState(0);
  const [chosenMode, setMode] = useState<ProgrammingMode | null>(null);
  const [controllerId, setControllerId] = useState('');
  const [project, setProject] = useState<PlcProject>(() => emptyProject());
  const [saved, setSaved] = useState<PlcProject>(project);
  const [name, setName] = useState(project.name);
  const [draft, setDraft] = useState<RuleDraft | null>(null);
  const [notice, setNotice] = useState<{ tone: NoticeTone; text: string } | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const restored = useRef<string | null>(null);

  const dirty = project !== saved;
  const hardware = hardwareOf(project);
  const { usbUpload } = hardwareCapabilities(hardware);
  // No Web Serial, or a board without rule firmware: nothing to connect to, so use the mode that works.
  const mode: ProgrammingMode = serial.supported === false || !usbUpload ? 'remote' : chosenMode ?? 'usb';
  const connected = serial.status === 'connected';

  useEffect(() => { dispatch(fetchControllers()); }, [dispatch]);

  // Restore first, then keep the draft up to date.
  useEffect(() => {
    if (restored.current !== userId) {
      restored.current = userId;
      try {
        const stored = window.sessionStorage.getItem(draftKey(userId));
        if (stored) {
          const p = parseProject(stored);
          setProject(p);
          setName(p.name);
          setNotice({ tone: 'info', text: `Restored your unsaved draft “${p.name}”.` });
        }
      } catch { /* no usable draft */ }
      return;
    }
    try {
      if (dirty) window.sessionStorage.setItem(draftKey(userId), serializeProject(project));
      else window.sessionStorage.removeItem(draftKey(userId));
    } catch { /* storage is full or blocked: the file download still works */ }
  }, [userId, project, dirty]);

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const update = useCallback<UpdateProject>((change) => {
    setProject((p) => {
      const next = change(p);
      return next === p ? p : { ...next, modified: new Date().toISOString() };
    });
  }, []);

  const replaceProject = useCallback((p: PlcProject, text: string) => {
    setProject(p);
    setSaved(p);
    setName(p.name);
    setDraft(null);
    setStep(0);
    setNotice({ tone: 'success', text });
  }, []);

  /** Asks first when unsaved work would be lost. */
  const guarded = (title: string, action: () => void) => {
    if (!dirty && !draft) action();
    else setConfirm({ title, body: 'The current project has changes that are not saved to a file. They will be lost.', action: 'Discard changes', danger: true, onConfirm: action });
  };

  const onFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      if (file.size > MAX_PROJECT_BYTES) throw new Error('The file is larger than 1 MB.');
      const p = parseProject(await file.text());
      guarded(`Open ${file.name}?`, () => replaceProject(p, `Opened ${file.name}: ${p.rules.length} rule${p.rules.length === 1 ? '' : 's'}.`));
    } catch (err) {
      setNotice({ tone: 'error', text: `${file.name} was not opened. ${err instanceof Error ? err.message : ''}` });
    }
  };

  const onSave = () => {
    const file = `${safeFileName(project.name)}.wcplc`;
    saveFile(file, serializeProject(project), 'application/json');
    setSaved(project);
    setNotice(draft
      ? { tone: 'warning', text: `Saved ${file} without the rule you are still editing.` }
      : { tone: 'success', text: `Saved ${file}.` });
  };

  const nameError = name.trim() ? null : 'The project needs a name.';
  const rulesProblem = useMemo(() => programError(project), [project]);
  const done = [
    mode === 'usb' ? connected : step > 0 || !!controllerId,
    step > 1 || project.rules.length > 0,
    !rulesProblem && !draft,
    isDeployed(project),
  ];

  return (
    <div className="space-y-5">
      <ControllerLiveBridge />
      <header>
        <h1 className="text-2xl font-bold tracking-tight text-foreground">Controller Programming</h1>
        <p className="mt-1 text-sm text-muted-foreground">Write rules for a controller, save them to a file, and upload them over USB.</p>
      </header>

      <section aria-label="Project file" className="surface-card rounded-xl border border-border/50 bg-card/60 p-4">
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-0 flex-1 basis-60">
            <Field label="Project name" error={nameError} hint={dirty ? 'Not saved to a file yet' : undefined}>
              {(f) => (
                <input
                  {...f} className={FIELD} value={name} maxLength={NAME_MAX}
                  onChange={(e) => {
                    const value = e.target.value;
                    setName(value);
                    if (value.trim()) update((p) => ({ ...p, name: value.trim() }));
                  }}
                />
              )}
            </Field>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={SECONDARY} onClick={() => guarded('Start a new project?', () => replaceProject(emptyProject(), 'Started a new project.'))}>
              <FilePlus2 className="h-4 w-4" aria-hidden="true" />New
            </button>
            <button type="button" className={SECONDARY} onClick={() => fileInput.current?.click()}>
              <FolderOpen className="h-4 w-4" aria-hidden="true" />Open
            </button>
            <input ref={fileInput} type="file" accept=".wcplc,.spaceplc" className="hidden" aria-label="Open a project file" onChange={onFile} />
            <button type="button" className={SECONDARY} disabled={!!nameError} onClick={onSave}>
              <Save className="h-4 w-4" aria-hidden="true" />Save .wcplc
            </button>
            <button type="button" className={SECONDARY} onClick={() => saveFile(`${safeFileName(project.name)}_BOM.csv`, bomCsv(project), 'text/csv;charset=utf-8')}>
              <Download className="h-4 w-4" aria-hidden="true" />Export BOM
            </button>
          </div>
        </div>
      </section>

      {notice && <Notice tone={notice.tone}>{notice.text}</Notice>}

      <nav aria-label="Programming steps">
        <ol className="grid grid-cols-2 gap-2 lg:grid-cols-4">
          {STEPS.map((s, i) => (
            <li key={s.title}>
              <button
                type="button" aria-current={i === step ? 'step' : undefined} onClick={() => setStep(i)}
                className={`flex h-full w-full items-center gap-3 rounded-xl border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 ${
                  i === step ? 'border-brand-500 bg-brand-500/10' : 'border-border/60 bg-card hover:bg-secondary/60'}`}
              >
                <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sm font-bold ${
                  i === step ? 'bg-primary text-primary-foreground' : done[i] ? 'bg-emerald-700 text-white' : 'bg-secondary text-foreground'}`}>
                  {done[i] && i !== step ? <Check className="h-4 w-4" aria-hidden="true" /> : i + 1}
                </span>
                <span className="min-w-0">
                  <span className="block text-sm font-semibold text-foreground">{s.title}{done[i] && <span className="sr-only"> (done)</span>}</span>
                  <span className="hidden text-xs text-muted-foreground sm:block">{s.hint}</span>
                </span>
              </button>
            </li>
          ))}
        </ol>
      </nav>

      {step > 0 && !usbUpload && (
        <Notice tone="warning">Draft for {variantOf(hardware).name}: these rules cannot be loaded onto this board yet. Channels and limits are those of the ESP32 DevKit V1.</Notice>
      )}

      {step === 0 && (
        <ConnectStep
          mode={mode} onMode={setMode} serial={serial} now={now} project={project} update={update}
          controllerId={controllerId} onController={setControllerId}
        />
      )}
      {step === 1 && <IoStep serial={serial} now={now} project={project} update={update} onConfirm={setConfirm} />}
      {step === 2 && <RulesStep project={project} update={update} draft={draft} onDraft={setDraft} />}
      {step === 3 && (
        <DeployStep
          mode={mode} serial={serial} now={now} project={project} update={update} hasDraft={!!draft}
          canProgram={canProgram} controllerId={controllerId} onConfirm={setConfirm} onStep={setStep}
        />
      )}

      <div className="flex items-center justify-between gap-3">
        <button type="button" className={SECONDARY} disabled={step === 0} onClick={() => setStep(step - 1)}>
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />Back
        </button>
        {step < STEPS.length - 1 && (
          <button type="button" className={PRIMARY} onClick={() => setStep(step + 1)}>
            Next: {STEPS[step + 1].title}<ArrowRight className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
      </div>

      {confirm && <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />}
    </div>
  );
}
