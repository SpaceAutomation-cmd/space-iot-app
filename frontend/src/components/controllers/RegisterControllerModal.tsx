'use client';

/**
 * Register / edit a 4G controller (D3.1). Creates or edits the registration record only:
 * no MQTT credentials are issued, shown or stored here.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Cpu, KeyRound, Loader2, X } from 'lucide-react';
import type { ControllerDevice } from '@/store/slices/controllerSlice';
import {
  COMMUNICATION_TYPES, EMPTY_REGISTRATION_FORM, ControllerModelOption, RegistrationErrors, RegistrationField,
  RegistrationFormValues, buildRegistrationPayload, formatIoSummary, validateRegistrationForm,
} from '@/lib/controllerRegistry';
import {
  fetchAssignableProjects, fetchControllerCatalog, registerControllerApi, updateControllerApi,
} from '@/lib/controllerRegistryApi';

export function formValuesFromDevice(d: ControllerDevice): RegistrationFormValues {
  const r = d.controller.registration;
  const loc = d.gsm?.location;
  return {
    ...EMPTY_REGISTRATION_FORM,
    name: d.name ?? '',
    assetId: d.controller.assetId ?? '',
    model: d.controller.model ?? '',
    communicationType: r?.communicationType || '4G',
    imei: d.gsm?.imei ?? '',
    project: r?.project ?? '',
    siteName: r?.siteName ?? '',
    simNumber: r?.simNumber ?? '',
    simProvider: r?.simProvider ?? '',
    description: d.description ?? '',
    latitude: loc ? String(loc.lat) : '',
    longitude: loc ? String(loc.lng) : '',
    installationNotes: r?.installationNotes ?? '',
    hardwareVersion: r?.hardwareVersion ?? '',
    firmwareVersion: r?.firmwareVersion ?? '',
  };
}

const inputCls = 'w-full px-3 py-2 text-sm bg-card/80 border border-border/50 rounded-xl outline-none transition-colors focus:border-brand-500/40 focus:ring-1 focus:ring-brand-500/20 disabled:opacity-60 disabled:cursor-not-allowed';
const selectCls = `${inputCls} cursor-pointer text-foreground dark:[color-scheme:dark]`;

interface Props {
  /** Present = edit mode. */
  device?: ControllerDevice;
  onClose: () => void;
  onSaved: (message: string) => void;
}

export function RegisterControllerModal({ device, onClose, onSaved }: Props) {
  const isEdit = !!device;
  const titleId = useId();
  const initial = useMemo(() => (device ? formValuesFromDevice(device) : undefined), [device]);
  const [values, setValues] = useState<RegistrationFormValues>(initial ?? EMPTY_REGISTRATION_FORM);
  const [errors, setErrors] = useState<RegistrationErrors>({});
  const [models, setModels] = useState<ControllerModelOption[] | null>(null);
  const [projects, setProjects] = useState<string[] | null>(null);
  const [projectScope, setProjectScope] = useState<'all' | 'own'>('own');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const firstFieldRef = useRef<HTMLInputElement>(null);

  // Load the model catalogue and assignable projects (GET only).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [cat, proj] = await Promise.all([fetchControllerCatalog(), fetchAssignableProjects()]);
      if (cancelled) return;
      if (!cat.ok || !proj.ok) { setLoadError((!cat.ok ? cat : proj as { message: string }).message); return; }
      setModels(cat.data.models);
      setProjects(proj.data.projects);
      setProjectScope(proj.data.scope);
      setValues((v) => ({
        ...v,
        model: v.model || cat.data.models[0]?.id || '',
        project: v.project || (proj.data.projects.length === 1 ? proj.data.projects[0] : ''),
      }));
    })();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => { firstFieldRef.current?.focus(); }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !saving) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, saving]);

  const selectedModel = models?.find((m) => m.id === values.model) ?? null;
  // Keep a project that is no longer assignable visible in edit mode (it was valid when saved).
  const projectOptions = useMemo(() => {
    const list = projects ?? [];
    return initial?.project && !list.some((p) => p.toLowerCase() === initial.project.toLowerCase()) ? [initial.project, ...list] : list;
  }, [projects, initial]);

  const set = (field: RegistrationField) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    const value = e.target.value;
    setValues((v) => ({ ...v, [field]: value }));
    if (errors[field]) setErrors((er) => ({ ...er, [field]: undefined }));
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitError(null);
    const found = validateRegistrationForm(values);
    setErrors(found);
    if (Object.keys(found).length) return;
    const payload = buildRegistrationPayload(values, initial);
    if (isEdit && Object.keys(payload).length === 0) { onClose(); return; }
    setSaving(true);
    const result = isEdit ? await updateControllerApi(device!._id, payload) : await registerControllerApi(payload);
    setSaving(false);
    if (!result.ok) { setSubmitError(result.message); return; }
    onSaved(isEdit ? `Controller "${values.name.trim()}" updated.` : `Controller "${values.name.trim()}" registered.`);
  };

  const field = (name: RegistrationField, label: string, opts: { required?: boolean; hint?: string; children?: React.ReactNode; className?: string } = {}) => (
    <div className={opts.className}>
      <label htmlFor={`${titleId}-${name}`} className="block text-xs font-medium text-muted-foreground mb-1">
        {label}{opts.required && <span className="text-red-600 dark:text-red-400" aria-hidden="true"> *</span>}
      </label>
      {opts.children ?? (
        <input
          id={`${titleId}-${name}`} value={values[name]} onChange={set(name)} className={inputCls}
          aria-invalid={!!errors[name]} aria-describedby={errors[name] ? `${titleId}-${name}-err` : undefined}
          ref={name === 'name' ? firstFieldRef : undefined}
        />
      )}
      {errors[name]
        ? <p id={`${titleId}-${name}-err`} className="mt-1 text-xs text-red-700 dark:text-red-400">{errors[name]}</p>
        : opts.hint && <p className="mt-1 text-[11px] text-muted-foreground">{opts.hint}</p>}
    </div>
  );

  const ready = !!models && !!projects;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm" onMouseDown={(e) => { if (e.target === e.currentTarget && !saving) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-labelledby={titleId} className="w-full max-w-2xl max-h-[92vh] flex flex-col rounded-2xl border border-border/50 bg-card/95 shadow-xl">
        <header className="flex items-start justify-between gap-3 px-5 py-4 border-b border-border/50">
          <div className="flex items-center gap-3 min-w-0">
            <div className="p-2 rounded-lg bg-brand-500/10 border border-brand-500/20 shrink-0">
              <Cpu className="w-4 h-4 text-brand-600 dark:text-brand-400" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2 id={titleId} className="text-base font-semibold text-foreground">{isEdit ? 'Edit 4G Controller' : 'Register 4G Controller'}</h2>
              <p className="text-xs text-muted-foreground">Fields marked <span className="text-red-600 dark:text-red-400">*</span> are required.</p>
            </div>
          </div>
          <button type="button" onClick={onClose} disabled={saving} aria-label="Close" className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted/50 disabled:opacity-50">
            <X className="w-4 h-4" />
          </button>
        </header>

        <form onSubmit={submit} noValidate className="flex-1 min-h-0 flex flex-col">
          <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-5">
            {loadError && (
              <div role="alert" className="flex items-start gap-2 px-3 py-2 rounded-xl border border-red-500/25 bg-red-500/5 text-sm text-red-700 dark:text-red-400">
                <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" /> Could not load form options: {loadError}
              </div>
            )}

            <fieldset className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <legend className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground mb-2">Identity</legend>
              {field('name', 'Controller name', { required: true })}
              {field('assetId', 'Controller ID', { required: true, hint: 'Unique, e.g. PH-ALPHA-01. Letters, digits, - and _.' })}
              {field('model', 'Controller model', {
                required: true,
                hint: isEdit ? 'The model cannot be changed after registration.' : undefined,
                children: (
                  <select id={`${titleId}-model`} value={values.model} onChange={set('model')} disabled={isEdit || !models} className={selectCls}>
                    {!models && <option value="">Loading…</option>}
                    {models?.map((m) => <option key={m.id} value={m.id}>{m.label} ({m.id})</option>)}
                    {isEdit && models && !selectedModel && <option value={values.model}>{values.model}</option>}
                  </select>
                ),
              })}
              {field('communicationType', 'Communication type', {
                required: true,
                children: (
                  <select id={`${titleId}-communicationType`} value={values.communicationType} onChange={set('communicationType')} className={selectCls}>
                    {COMMUNICATION_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                  </select>
                ),
              })}
              {field('imei', 'IMEI', { required: true, hint: '15 digits (modem IMEI).' })}
              <div>
                <p className="block text-xs font-medium text-muted-foreground mb-1">IO capability (from model)</p>
                <p className="px-3 py-2 text-sm rounded-xl border border-dashed border-border/60 bg-muted/20 tabular-nums" aria-live="polite">
                  {formatIoSummary(selectedModel?.io) ?? '—'}
                </p>
              </div>
            </fieldset>

            <fieldset className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <legend className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground mb-2">Assignment</legend>
              {field('project', 'Project', {
                required: true,
                hint: projectScope === 'own' ? 'You can assign controllers to your own project only.' : undefined,
                children: (
                  <select id={`${titleId}-project`} value={values.project} onChange={set('project')} disabled={!projects} className={selectCls} aria-invalid={!!errors.project}>
                    <option value="">{projects ? (projectOptions.length ? 'Select a project…' : 'No projects available') : 'Loading…'}</option>
                    {projectOptions.map((p) => <option key={p} value={p}>{p}</option>)}
                  </select>
                ),
              })}
              {field('siteName', 'Site / location name', { required: true })}
              {field('latitude', 'Latitude', { hint: 'Optional, decimal degrees.' })}
              {field('longitude', 'Longitude', { hint: 'Optional, decimal degrees.' })}
            </fieldset>
            {projects && projects.length === 0 && (
              <p className="text-xs text-amber-700 dark:text-amber-400">
                {projectScope === 'own' ? 'Your account has no project assigned. Ask an administrator to assign one before registering controllers.' : 'No projects exist yet. Assign a project to a user first.'}
              </p>
            )}

            <fieldset className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <legend className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground mb-2">SIM &amp; hardware (optional)</legend>
              {field('simNumber', 'SIM number')}
              {field('simProvider', 'SIM provider')}
              {field('hardwareVersion', 'Hardware version')}
              {field('firmwareVersion', 'Firmware version', { hint: 'As installed. The dashboard shows the version the controller reports.' })}
            </fieldset>

            <fieldset className="grid grid-cols-1 gap-3">
              <legend className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground mb-2">Notes (optional)</legend>
              {field('description', 'Description', {
                children: <input id={`${titleId}-description`} value={values.description} onChange={set('description')} className={inputCls} />,
              })}
              {field('installationNotes', 'Installation notes', {
                children: <textarea id={`${titleId}-installationNotes`} rows={3} value={values.installationNotes} onChange={set('installationNotes')} className={`${inputCls} resize-y`} />,
              })}
            </fieldset>

            {!isEdit && (
              <p className="flex items-start gap-2 text-xs text-muted-foreground">
                <KeyRound className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden="true" />
                Registering creates the controller record only. No MQTT credentials are issued here, so the controller cannot connect until credentials are issued separately.
              </p>
            )}
          </div>

          <footer className="px-5 py-4 border-t border-border/50 space-y-3">
            {submitError && (
              <div role="alert" className="flex items-start gap-2 px-3 py-2 rounded-xl border border-red-500/25 bg-red-500/5 text-sm text-red-700 dark:text-red-400">
                <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" /> {submitError}
              </div>
            )}
            <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
              <button type="button" onClick={onClose} disabled={saving} className="px-4 py-2 text-sm font-medium rounded-xl border border-border/50 hover:bg-muted/40 disabled:opacity-50">
                Cancel
              </button>
              <button type="submit" disabled={saving || !ready} className="inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium rounded-xl bg-gradient-to-r from-brand-500 to-cyan-500 text-white disabled:opacity-50 disabled:cursor-not-allowed">
                {saving && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
                {isEdit ? 'Save changes' : 'Register controller'}
              </button>
            </div>
          </footer>
        </form>
      </div>
    </div>
  );
}
