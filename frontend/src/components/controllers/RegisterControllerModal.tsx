'use client';

/**
 * Register / edit a 4G controller (D3.1). Creates or edits the registration record only:
 * no MQTT credentials are issued, shown or stored here.
 * Phase 2B: assignment uses the real Project → Plant → Site hierarchy (cascading selects from
 * GET /api/hierarchy/tree, already scoped to what the caller may assign). When no site exists yet
 * a site name can be typed instead. Legacy free-text project labels are kept until changed.
 * Plug & Approve quick register: the default board profile is preselected and, for engineering
 * roles, "Auto-arm for 24 hours" is on by default (sends armMinutes; the backend checks the role).
 * MAC / ICCID are optional and locked on first boot (trust on first use).
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useDispatch, useSelector } from 'react-redux';
import { AlertTriangle, Cpu, KeyRound, Loader2, X } from 'lucide-react';
import type { ControllerDevice } from '@/store/slices/controllerSlice';
import type { AppDispatch, RootState } from '@/store/store';
import { fetchHierarchyTree } from '@/store/slices/hierarchySlice';
import { canManageHierarchy, findPlant, findProject, findSite, plantsFor, sitesFor } from '@/lib/hierarchy';
import { useRole } from '@/hooks/useRole';
import {
  COMMUNICATION_TYPES, EMPTY_REGISTRATION_FORM, ControllerModelOption, RegistrationErrors, RegistrationField,
  RegistrationFormValues, buildRegistrationPayload, formatIoSummary, validateRegistrationForm,
} from '@/lib/controllerRegistry';
import { CatalogHints, fetchControllerCatalog, registerControllerApi, updateControllerApi } from '@/lib/controllerRegistryApi';
import { BoardProfileView, ProvisioningMode, pickProfile } from '@/lib/boardProfiles';
import { listBoardProfilesApi } from '@/lib/provisioningApi';
import { API_BASE_URL } from '@/lib/config';
import { ConfigHCard } from '@/components/fleet/ConfigHCard';
import { AUTO_ARM_LABEL, TOFU_IDENTITY_HINT, canManageProvisioning, withAutoArm } from '@/lib/provisioning';

/** Select value for "keep the legacy free-text project label". */
const LEGACY = '__legacy__';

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
    projectId: r?.projectId ?? '',
    plantId: r?.plantId ?? '',
    siteId: r?.siteId ?? '',
    siteName: r?.siteName ?? '',
    boardProfileId: d.controller.boardProfileId ?? '',
    macAddress: d.controller.macAddress ?? '',
    simIccid: d.controller.simIccid ?? '',
    apn: d.controller.apn ?? '',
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
  const [loadError, setLoadError] = useState<string | null>(null);
  const dispatch = useDispatch<AppDispatch>();
  const { tree, loaded: treeLoaded, error: treeError } = useSelector((s: RootState) => s.hierarchy);
  const { role, canAccessModule } = useRole();
  // Fleet commissioning: board profiles + broker hints for the generated config.h (secrets stay in state).
  const [profiles, setProfiles] = useState<BoardProfileView[] | null>(null);
  const [hints, setHints] = useState<CatalogHints>({});
  const [cfgMode, setCfgMode] = useState<ProvisioningMode>('zero-touch');
  const [batchToken, setBatchToken] = useState('');
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // Quick register: auto-arm (24 h) is on by default for engineering roles.
  const canArm = canManageProvisioning(role);
  const [autoArm, setAutoArm] = useState(true);
  const firstFieldRef = useRef<HTMLInputElement>(null);

  // Load the model catalogue and a fresh hierarchy tree (GET only).
  useEffect(() => {
    let cancelled = false;
    dispatch(fetchHierarchyTree());
    (async () => {
      const cat = await fetchControllerCatalog();
      if (cancelled) return;
      if (!cat.ok) { setLoadError(cat.message); return; }
      setModels(cat.data.models);
      setHints({ broker: cat.data.broker, bootstrap: cat.data.bootstrap });
      const bp = await listBoardProfilesApi();
      if (cancelled) return;
      const list = bp.ok ? bp.data.profiles.map(pickProfile).filter((x): x is BoardProfileView => x !== null) : [];
      setProfiles(list);
      // New registrations start on the default active profile (the firmware's own pin map).
      if (!device) setValues((v) => (v.boardProfileId ? v : { ...v, boardProfileId: list.find((x) => x.isDefault && x.status === 'active')?.id ?? '' }));
      setValues((v) => ({ ...v, model: v.model || cat.data.models[0]?.id || '' }));
    })();
    return () => { cancelled = true; };
  }, [dispatch, device]);
  // A single project in scope is preselected for new registrations.
  useEffect(() => {
    if (isEdit || !tree || tree.projects.length !== 1) return;
    const only = tree.projects[0];
    if (only.status === 'active') setValues((v) => (v.projectId || v.project ? v : { ...v, projectId: only.id }));
  }, [tree, isEdit]);

  useEffect(() => { firstFieldRef.current?.focus(); }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !saving) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, saving]);

  const selectedModel = models?.find((m) => m.id === values.model) ?? null;
  const selectedProfile = profiles?.find((p) => p.id === values.boardProfileId) ?? null;
  /** Host the device calls for bootstrap: the API origin when absolute, otherwise this site. */
  const bootstrapHost = () => {
    try { return new URL(API_BASE_URL).host || null; } catch { return typeof window !== 'undefined' ? window.location.host : null; }
  };
  // Hierarchy selects. A linked node that is not in the caller's tree (scope changed) stays visible.
  const projectSelect = values.projectId || (values.project ? LEGACY : '');
  const plants = plantsFor(tree, values.projectId);
  const sites = sitesFor(tree, values.projectId, values.plantId);
  const keepProject = values.projectId && !findProject(tree, values.projectId) ? (initial?.project || 'Current project') : null;
  const keepPlant = values.plantId && !findPlant(tree, values.plantId) ? (device?.controller.registration?.plantName || 'Current plant') : null;
  const keepSite = values.siteId && !findSite(tree, values.siteId) ? (initial?.siteName || 'Current site') : null;
  const noSitesHere = !!values.projectId && sites.length === 0 && !keepSite;

  const changeLevel = (level: 'projectId' | 'plantId' | 'siteId') => (e: React.ChangeEvent<HTMLSelectElement>) => {
    const value = e.target.value;
    setValues((v) => {
      if (level === 'projectId') {
        if (value === LEGACY) return { ...v, projectId: '', plantId: '', siteId: '', project: initial?.project ?? '' };
        return { ...v, projectId: value, plantId: '', siteId: '', siteName: v.siteId ? '' : v.siteName, ...(value ? {} : { project: '' }) };
      }
      // A dropped linked site must not leave its name behind as typed text.
      if (level === 'plantId') return { ...v, plantId: value, siteId: '', siteName: v.siteId ? '' : v.siteName };
      const site = findSite(tree, value);
      return site
        ? { ...v, siteId: site.id, plantId: site.plantId, projectId: site.projectId, siteName: site.name }
        : { ...v, siteId: '', siteName: v.siteId ? '' : v.siteName };
    });
    if (errors.siteName) setErrors((er) => ({ ...er, siteName: undefined }));
  };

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
    // New registrations: armed for 24 h by default (engineering roles only; the backend enforces it).
    const armed = !isEdit && autoArm && canArm;
    setSaving(true);
    const result = isEdit ? await updateControllerApi(device!._id, payload) : await registerControllerApi(withAutoArm(payload, role, autoArm));
    setSaving(false);
    if (!result.ok) { setSubmitError(result.message); return; }
    onSaved(isEdit
      ? `Controller "${values.name.trim()}" updated.`
      : armed
        ? `Controller "${values.name.trim()}" registered and armed for 24 hours — flash config.h and power it on; it connects by itself.`
        : `Controller "${values.name.trim()}" registered.`);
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

  const ready = !!models && (treeLoaded || !!treeError);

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
              {field('projectId', 'Project', {
                hint: tree?.scope === 'own' ? 'Optional. Projects available to your account.' : 'Optional.',
                children: (
                  <select id={`${titleId}-projectId`} value={projectSelect} onChange={changeLevel('projectId')} disabled={!treeLoaded && !treeError} className={selectCls}>
                    <option value="">{treeLoaded || treeError ? 'No project' : 'Loading…'}</option>
                    {values.project && initial?.project && !initial.projectId && <option value={LEGACY}>{initial.project} (label only, not linked)</option>}
                    {keepProject && <option value={values.projectId}>{keepProject}</option>}
                    {tree?.projects.map((p) => (
                      <option key={p.id} value={p.id} disabled={p.status === 'inactive' && p.id !== initial?.projectId}>
                        {p.name} ({p.code}){p.status === 'inactive' ? ' — inactive' : ''}
                      </option>
                    ))}
                  </select>
                ),
              })}
              {field('plantId', 'Plant', {
                hint: values.projectId ? 'Optional.' : 'Choose a project first.',
                children: (
                  <select id={`${titleId}-plantId`} value={values.plantId} onChange={changeLevel('plantId')} disabled={!values.projectId || (!plants.length && !keepPlant)} className={selectCls}>
                    <option value="">{values.projectId && !plants.length ? 'No plants in this project' : 'No plant'}</option>
                    {keepPlant && <option value={values.plantId}>{keepPlant}</option>}
                    {plants.map((p) => <option key={p.id} value={p.id} disabled={p.status === 'inactive' && p.id !== initial?.plantId}>{p.name} ({p.code}){p.status === 'inactive' ? ' — inactive' : ''}</option>)}
                  </select>
                ),
              })}
              {field('siteId', 'Site', {
                hint: noSitesHere ? 'No sites here yet: type a site / location name below.' : 'Choose a site, or leave empty and type a location name.',
                children: (
                  <select id={`${titleId}-siteId`} value={values.siteId} onChange={changeLevel('siteId')} disabled={!values.projectId || (!sites.length && !keepSite)} className={selectCls}>
                    <option value="">{values.projectId ? 'Not listed — type a name' : 'Choose a project first'}</option>
                    {keepSite && <option value={values.siteId}>{keepSite}</option>}
                    {sites.map((s2) => <option key={s2.id} value={s2.id} disabled={s2.status === 'inactive' && s2.id !== initial?.siteId}>{s2.name} ({s2.code}){s2.status === 'inactive' ? ' — inactive' : ''}</option>)}
                  </select>
                ),
              })}
              {values.siteId
                ? (
                  <div>
                    <p className="block text-xs font-medium text-muted-foreground mb-1">Site location</p>
                    <p className="px-3 py-2 text-sm rounded-xl border border-dashed border-border/60 bg-muted/20 break-words">
                      {(() => { const st = findSite(tree, values.siteId); return st ? [st.address, st.coordinates ? `${st.coordinates.latitude.toFixed(5)}, ${st.coordinates.longitude.toFixed(5)}` : null].filter(Boolean).join(' · ') || 'No address or GPS position recorded' : values.siteName; })()}
                    </p>
                  </div>
                )
                : field('siteName', 'Site / location name', { required: true })}
              {field('latitude', 'Latitude', { hint: 'Optional, decimal degrees (controller position).' })}
              {field('longitude', 'Longitude', { hint: 'Optional, decimal degrees.' })}
            </fieldset>
            {treeError && (
              <p className="text-xs text-amber-700 dark:text-amber-400">Projects could not be loaded ({treeError.message}). You can still register without a project.</p>
            )}
            {treeLoaded && tree && tree.projects.length === 0 && (
              <p className="text-xs text-amber-700 dark:text-amber-400">
                No projects {tree.scope === 'own' ? 'are available to your account' : 'exist yet'}, so the controller is registered without one.{' '}
                {canManageHierarchy(role) && canAccessModule('scada.hierarchy') ? <Link href="/scada/hierarchy" className="underline underline-offset-2">Create projects, plants and sites</Link> : 'Ask an engineer or administrator to create your project.'}
              </p>
            )}

            <fieldset className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <legend className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground mb-2">Board &amp; hardware identity</legend>
              {field('boardProfileId', 'Board profile / hardware revision', {
                hint: selectedProfile ? `Pinout ${selectedProfile.pinoutHash.slice(0, 12)} — bootstrap refuses firmware built for another revision.` : 'Choose the PCB revision this controller is built on.',
                children: (
                  <select id={`${titleId}-boardProfileId`} value={values.boardProfileId} onChange={set('boardProfileId')} disabled={!profiles} className={selectCls}>
                    <option value="">{profiles ? 'No board profile' : 'Loading…'}</option>
                    {profiles?.filter((p) => p.status === 'active' || p.id === values.boardProfileId).map((p) => (
                      <option key={p.id} value={p.id}>{p.code} {p.hardwareRevision}{p.isDefault ? ' (default)' : ''}{p.status === 'archived' ? ' — archived' : ''}</option>
                    ))}
                  </select>
                ),
              })}
              {field('macAddress', 'ESP32 MAC address', { hint: `${TOFU_IDENTITY_HINT}. When set, bootstrap must report the same MAC.` })}
              {field('simIccid', 'SIM ICCID', { hint: `${TOFU_IDENTITY_HINT}. 18–22 digits (AT+QCCID).` })}
              {field('apn', 'APN', { hint: 'Optional; returned to the device at bootstrap.' })}
            </fieldset>

            {selectedProfile && (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <div role="radiogroup" aria-label="Provisioning mode" className="inline-flex rounded-lg border border-border/50 p-0.5 text-xs">
                    {(['zero-touch', 'manual'] as const).map((m) => (
                      <button key={m} type="button" role="radio" aria-checked={cfgMode === m} onClick={() => setCfgMode(m)}
                        className={`px-2.5 py-1 rounded-md ${cfgMode === m ? 'bg-brand-500/15 text-brand-700 dark:text-brand-300 font-medium' : 'text-muted-foreground'}`}>
                        {m === 'zero-touch' ? 'Zero-touch batch' : 'Single-device manual'}
                      </button>
                    ))}
                  </div>
                  {cfgMode === 'zero-touch' && (
                    <input aria-label="Provisioning token (optional)" value={batchToken} onChange={(e) => setBatchToken(e.target.value)} placeholder="spt_… batch token (optional)"
                      autoComplete="off" spellCheck={false} className={`${inputCls} !w-auto flex-1 min-w-[12rem] font-mono text-xs`} />
                  )}
                </div>
                <p className="text-[11px] text-muted-foreground">
                  {cfgMode === 'zero-touch'
                    ? (!isEdit && canArm && autoArm
                      ? 'One file for the whole batch. The controller is armed for 24 hours on registration, so the flashed device fetches its own credentials on first boot. The token is not saved here.'
                      : 'One file for the whole batch. After registering, arm the controller in the Registry; the device then fetches its own credentials. The token is not saved here.')
                    : 'CTRL_ID and the one-time MQTT password are filled in by "Issue credentials" after registration.'}
                  {hints.bootstrap && !hints.bootstrap.available && cfgMode === 'zero-touch' ? ' Zero-touch needs the local MQTT broker (MQTT_MODE=local) on this server.' : ''}
                </p>
                <ConfigHCard compact input={{
                  profile: selectedProfile, mode: cfgMode,
                  ctrlId: device?.controller.controllerId ?? null,
                  provisioningToken: cfgMode === 'zero-touch' ? batchToken.trim() || null : null,
                  bootstrapHost: bootstrapHost(),
                  mqttHost: hints.broker?.host ?? null, mqttPort: hints.broker?.port ?? null,
                  apn: values.apn.trim() || null,
                  controllerLabel: [values.name.trim(), values.assetId.trim()].filter(Boolean).join(' · ') || null,
                }} />
              </div>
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

            {!isEdit && canArm && (
              <label className="flex items-start gap-2.5 px-3 py-2.5 rounded-xl border border-brand-500/25 bg-brand-500/5 text-sm cursor-pointer">
                <input type="checkbox" checked={autoArm} onChange={(e) => setAutoArm(e.target.checked)} className="mt-0.5 h-4 w-4 accent-brand-500" />
                <span>
                  <span className="font-medium text-foreground">{AUTO_ARM_LABEL}</span>
                  <span className="block text-xs text-muted-foreground">
                    The flashed controller fetches its own MQTT credentials on first boot (zero-touch, valid batch token required). MAC and ICCID are locked on that first boot if left empty. The window closes by itself.
                  </span>
                </span>
              </label>
            )}
            {!isEdit && (
              <p className="flex items-start gap-2 text-xs text-muted-foreground">
                <KeyRound className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden="true" />
                {canArm && autoArm
                  ? 'No MQTT credentials are shown here. The device receives its own password over the bootstrap API while armed; manual devices use "Issue credentials" in the Registry instead.'
                  : 'Registering creates the controller record only. No MQTT credentials are issued here, so the controller cannot connect until it is armed or credentials are issued separately.'}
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
