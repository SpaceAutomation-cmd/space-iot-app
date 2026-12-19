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
 * Compact layout: the essentials (name, Controller ID, IMEI, site, MCU, 4G module, auto-arm) are
 * always visible; everything else sits in a collapsed "Advanced & optional details" section.
 * Firmware: config.h + a starter <Controller ID>.ino are generated for any MCU + 4G module (the
 * default pinout stands in when no saved board profile matches), behind "Preview firmware" and
 * again in the "Controller registered — firmware files ready" step after registering.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useDispatch, useSelector } from 'react-redux';
import { AlertTriangle, CheckCircle2, ChevronDown, Cpu, FileCode2, KeyRound, Loader2, X } from 'lucide-react';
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
import { BoardProfileView, ProvisioningMode, identityFieldsFor, ioCountsOfPins, pickProfile, pickProfileForHardware, profilesForHardware } from '@/lib/boardProfiles';
import { IO_KINDS, IO_LIMITS, LEGACY_IO, effectiveIoCounts, ioSummary, sameIoCounts } from '@/lib/controllerChannels';
import type { IoCounts } from '@/lib/controllerChannels';
import { DEFAULT_MCU, DEFAULT_MODEM, MCU_CATALOG, MCU_IDS, MODEM_CATALOG, MODEM_IDS } from '@/lib/hardwareCatalog';
import type { McuId, ModemId } from '@/lib/hardwareCatalog';
import { listBoardProfilesApi } from '@/lib/provisioningApi';
import { API_BASE_URL } from '@/lib/config';
import { IO_PRESETS, presetCounts, resolveFirmwareProfile } from '@/lib/firmwareTemplates';
import type { IoPresetId } from '@/lib/firmwareTemplates';
import { FirmwareFilesPanel } from '@/components/fleet/FirmwareFilesPanel';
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

/** Fields shown outside the Advanced section; errors anywhere else open it. */
const ESSENTIAL_FIELDS: readonly RegistrationField[] = ['name', 'assetId', 'imei', 'siteName'];

const inputCls = 'w-full px-3 py-1.5 text-sm bg-card/80 border border-border/50 rounded-xl outline-none transition-colors focus:border-brand-500/40 focus:ring-1 focus:ring-brand-500/20 disabled:opacity-60 disabled:cursor-not-allowed';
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
  // MCU / 4G module selectors: they narrow the board profile list (the profile carries both).
  const [mcuFilter, setMcuFilter] = useState<McuId | ''>('');
  const [modemFilter, setModemFilter] = useState<ModemId | ''>('');
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // Quick register: auto-arm (24 h) is on by default for engineering roles.
  const canArm = canManageProvisioning(role);
  const [autoArm, setAutoArm] = useState(true);
  const firstFieldRef = useRef<HTMLInputElement>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  // I/O profile for a controller without a saved board profile (a profile fixes its own mix).
  const [ioPreset, setIoPreset] = useState<IoPresetId>('standard');
  const [customIo, setCustomIo] = useState<IoCounts>({ ...LEGACY_IO });
  /** Set after a successful registration: the modal switches to the firmware files step. */
  const [registered, setRegistered] = useState<{ message: string } | null>(null);
  /** Closing after registering still reports the save (the list refreshes). */
  const close = () => { if (registered) onSaved(registered.message); else onClose(); };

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
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || saving) return;
      if (registered) onSaved(registered.message); else onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, onSaved, registered, saving]);

  const selectedModel = models?.find((m) => m.id === values.model) ?? null;
  const selectedProfile = profiles?.find((p) => p.id === values.boardProfileId) ?? null;
  // The MCU / 4G module shown: the selected profile's, else the chosen one, else the catalog default.
  const hwMcu: McuId = selectedProfile?.mcu ?? (mcuFilter || DEFAULT_MCU);
  const hwModem: ModemId = selectedProfile?.modem ?? (modemFilter || DEFAULT_MODEM);
  const identity = identityFieldsFor(hwMcu, TOFU_IDENTITY_HINT);
  // MCUs without a Wi-Fi MAC bootstrap by IMEI + ICCID: the MAC field is hidden unless one is stored.
  const showMac = MCU_CATALOG[hwMcu].hasWifiMac || !!values.macAddress.trim();
  // Firmware files exist for every MCU + module: the saved profile, or the default pinout.
  const requestedIo = useMemo<IoCounts | null>(
    () => (selectedProfile || isEdit ? null : ioPreset === 'custom' ? customIo : presetCounts(ioPreset, hwMcu)),
    [selectedProfile, isEdit, ioPreset, customIo, hwMcu],
  );
  const firmwareProfile = useMemo(() => resolveFirmwareProfile(selectedProfile, hwMcu, hwModem, requestedIo), [selectedProfile, hwMcu, hwModem, requestedIo]);
  // The mix the controller will have: the profile's pins (or the pins actually placed for the preset).
  const plannedIo: IoCounts = isEdit && device ? effectiveIoCounts(device.controller) : ioCountsOfPins(firmwareProfile.pins);
  const ioEmpty = !isEdit && IO_KINDS.every((k) => plannedIo[k] === 0);
  // Sent only for a new controller without a profile whose mix differs from the model's (profile → backend derives it).
  const ioCountsToSend: IoCounts | null = !isEdit && !selectedProfile && !ioEmpty && !sameIoCounts(plannedIo, selectedModel?.io ?? LEGACY_IO) ? plannedIo : null;
  const ioShort = !isEdit && !selectedProfile && requestedIo && !sameIoCounts(requestedIo, plannedIo);
  const changeHardware = (kind: 'mcu' | 'modem') => (e: React.ChangeEvent<HTMLSelectElement>) => {
    const nextMcu = kind === 'mcu' ? (e.target.value as McuId) : hwMcu;
    const nextModem = kind === 'modem' ? (e.target.value as ModemId) : hwModem;
    setMcuFilter(nextMcu);
    setModemFilter(nextModem);
    setValues((v) => ({ ...v, boardProfileId: pickProfileForHardware(profiles ?? [], nextMcu, nextModem, v.boardProfileId) }));
  };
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
    if (Object.keys(found).length) {
      if ((Object.keys(found) as RegistrationField[]).some((k) => !ESSENTIAL_FIELDS.includes(k))) setAdvancedOpen(true);
      return;
    }
    if (ioEmpty) { setSubmitError('Choose an I/O profile with at least one channel (DI, DO, AI or AO).'); return; }
    const basePayload = buildRegistrationPayload(values, initial);
    const payload = ioCountsToSend ? { ...basePayload, ioCounts: ioCountsToSend } : basePayload;
    if (isEdit && Object.keys(payload).length === 0) { onClose(); return; }
    // New registrations: armed for 24 h by default (engineering roles only; the backend enforces it).
    const armed = !isEdit && autoArm && canArm;
    setSaving(true);
    const result = isEdit ? await updateControllerApi(device!._id, payload) : await registerControllerApi(withAutoArm(payload, role, autoArm));
    setSaving(false);
    if (!result.ok) { setSubmitError(result.message); return; }
    if (isEdit) { onSaved(`Controller "${values.name.trim()}" updated.`); return; }
    // New controller: show the firmware files step; Done (or closing) reports the save.
    setRegistered({
      message: armed
        ? `Controller "${values.name.trim()}" registered and armed for 24 hours — flash config.h and power it on; it connects by itself.`
        : `Controller "${values.name.trim()}" registered.`,
    });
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
  const linkedSite = values.siteId ? findSite(tree, values.siteId) : null;
  const boardSummary = selectedProfile ? `${selectedProfile.code} ${selectedProfile.hardwareRevision}` : `Default ${hwMcu} pinout`;
  const firmwareInput = {
    profile: firmwareProfile, mode: cfgMode,
    ctrlId: device?.controller.controllerId ?? null,
    provisioningToken: cfgMode === 'zero-touch' ? batchToken.trim() || null : null,
    bootstrapHost: bootstrapHost(),
    mqttHost: hints.broker?.host ?? null, mqttPort: hints.broker?.port ?? null,
    apn: values.apn.trim() || null,
    controllerLabel: [values.name.trim(), values.assetId.trim()].filter(Boolean).join(' · ') || null,
  };
  const legend = 'text-[11px] font-semibold uppercase tracking-wider text-muted-foreground mb-1.5';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm" onMouseDown={(e) => { if (e.target === e.currentTarget && !saving) close(); }}>
      <div role="dialog" aria-modal="true" aria-labelledby={titleId} className="w-full max-w-2xl max-h-[92vh] flex flex-col rounded-2xl border border-border/50 bg-card/95 shadow-xl">
        <header className="flex items-start justify-between gap-3 px-5 py-3 border-b border-border/50">
          <div className="flex items-center gap-3 min-w-0">
            <div className={`p-2 rounded-lg shrink-0 border ${registered ? 'bg-emerald-500/10 border-emerald-500/20' : 'bg-brand-500/10 border-brand-500/20'}`}>
              {registered
                ? <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                : <Cpu className="w-4 h-4 text-brand-600 dark:text-brand-400" aria-hidden="true" />}
            </div>
            <div className="min-w-0">
              <h2 id={titleId} className="text-base font-semibold text-foreground">
                {registered ? 'Controller Registered — Firmware Files Ready' : isEdit ? 'Edit 4G Controller' : 'Register 4G Controller'}
              </h2>
              <p className="text-xs text-muted-foreground">
                {registered
                  ? `${hwMcu} + ${hwModem}: flash both files, then power the controller on.`
                  : <>Fields marked <span className="text-red-600 dark:text-red-400">*</span> are required.</>}
              </p>
            </div>
          </div>
          <button type="button" onClick={close} disabled={saving} aria-label="Close" className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted/50 disabled:opacity-50">
            <X className="w-4 h-4" />
          </button>
        </header>

        {registered ? (
          <>
            <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-3" data-testid="registered-step">
              <p role="status" className="flex items-start gap-2 px-3 py-2 rounded-xl border border-emerald-500/25 bg-emerald-500/5 text-sm text-emerald-800 dark:text-emerald-300">
                <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" /> {registered.message}
              </p>
              <FirmwareFilesPanel input={firmwareInput} profile={firmwareProfile} controllerId={values.assetId.trim() || null} />
            </div>
            <footer className="px-5 py-3 border-t border-border/50 flex justify-end">
              <button type="button" onClick={() => onSaved(registered.message)} className="px-4 py-2 text-sm font-medium rounded-xl bg-gradient-to-r from-brand-500 to-cyan-500 text-white">
                Done
              </button>
            </footer>
          </>
        ) : (
        <form onSubmit={submit} noValidate className="flex-1 min-h-0 flex flex-col">
          <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-3">
            {loadError && (
              <div role="alert" className="flex items-start gap-2 px-3 py-2 rounded-xl border border-red-500/25 bg-red-500/5 text-sm text-red-700 dark:text-red-400">
                <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" /> Could not load form options: {loadError}
              </div>
            )}

            {/* ── Essentials (always visible) ── */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-2" data-testid="register-essentials">
              {field('name', 'Controller name', { required: true })}
              {field('assetId', 'Controller ID', { required: true, hint: 'Unique, e.g. PH-ALPHA-01. Letters, digits, - and _.' })}
              {field('imei', 'IMEI', { required: true, hint: '15 digits (modem IMEI).' })}
              {linkedSite || values.siteId
                ? field('siteName', 'Site / location name', {
                  required: true,
                  hint: 'From the hierarchy site chosen under Advanced.',
                  children: <input id={`${titleId}-siteName`} value={linkedSite?.name ?? values.siteName} readOnly aria-readonly="true" className={`${inputCls} bg-muted/30`} />,
                })
                : field('siteName', 'Site / location name', { required: true })}
              <div>
                <label htmlFor={`${titleId}-mcu`} className="block text-xs font-medium text-muted-foreground mb-1">MCU</label>
                <select id={`${titleId}-mcu`} value={hwMcu} onChange={changeHardware('mcu')} disabled={!profiles} className={selectCls}>
                  {MCU_IDS.map((id) => <option key={id} value={id}>{MCU_CATALOG[id].name}</option>)}
                </select>
              </div>
              <div>
                <label htmlFor={`${titleId}-modem`} className="block text-xs font-medium text-muted-foreground mb-1">4G module</label>
                <select id={`${titleId}-modem`} value={hwModem} onChange={changeHardware('modem')} disabled={!profiles} className={selectCls}>
                  {MODEM_IDS.map((id) => <option key={id} value={id}>{MODEM_CATALOG[id].name}</option>)}
                </select>
              </div>
              <div className="sm:col-span-2" data-testid="io-profile">
                <label htmlFor={`${titleId}-io`} className="block text-xs font-medium text-muted-foreground mb-1">I/O profile</label>
                {selectedProfile || isEdit ? (
                  <p id={`${titleId}-io`} className="text-sm">
                    <span className="font-mono tabular-nums" data-testid="io-profile-summary">{ioSummary(plannedIo)}</span>
                    <span className="text-[11px] text-muted-foreground"> — {isEdit ? 'fixed at registration' : `from board profile ${selectedProfile!.code}`}</span>
                  </p>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center gap-2">
                      <select id={`${titleId}-io`} value={ioPreset} onChange={(e) => setIoPreset(e.target.value as IoPresetId)} className={`${selectCls} !w-auto`}>
                        {IO_PRESETS.map((p) => <option key={p.id} value={p.id} title={p.hint}>{p.label}</option>)}
                      </select>
                      <span className="font-mono tabular-nums text-xs" data-testid="io-profile-summary">{ioSummary(plannedIo)}</span>
                    </div>
                    {ioPreset === 'custom' && (
                      <div className="mt-2 grid grid-cols-4 gap-2">
                        {IO_KINDS.map((k) => (
                          <label key={k} className="block text-[11px] text-muted-foreground">
                            {k.toUpperCase()} (0–{IO_LIMITS[k]})
                            <input
                              type="number" min={0} max={IO_LIMITS[k]} step={1} value={customIo[k]} className={inputCls}
                              onChange={(e) => {
                                const n = Math.max(0, Math.min(IO_LIMITS[k], Math.floor(Number(e.target.value) || 0)));
                                setCustomIo((c) => ({ ...c, [k]: n }));
                              }}
                            />
                          </label>
                        ))}
                      </div>
                    )}
                    {ioEmpty && <p className="mt-1 text-xs text-red-700 dark:text-red-400">Configure at least one I/O channel.</p>}
                    {ioShort && <p className="mt-1 text-[11px] text-amber-700 dark:text-amber-400">Only {ioSummary(plannedIo)} fit the free {MCU_CATALOG[hwMcu].name} pins; save a board profile for a different layout.</p>}
                    {!sameIoCounts(plannedIo, LEGACY_IO) && (
                      <p className="mt-1 text-[11px] text-muted-foreground">Zero-touch arming checks the pinout: for a non-standard mix on a production PCB, save it as a board profile first.</p>
                    )}
                  </>
                )}
              </div>
            </div>

            {!isEdit && canArm && (
              <label className="flex items-center gap-2 text-sm cursor-pointer" title="The flashed controller fetches its own MQTT credentials on first boot (zero-touch, valid batch token required). MAC and ICCID are locked on that first boot if left empty. The window closes by itself.">
                <input type="checkbox" checked={autoArm} onChange={(e) => setAutoArm(e.target.checked)} className="h-4 w-4 accent-brand-500" />
                <span className="font-medium text-foreground">{AUTO_ARM_LABEL}</span>
                <span className="text-xs text-muted-foreground">— fetches its own credentials on first boot</span>
              </label>
            )}

            {/* ── Firmware preview (collapsed) ── */}
            <div className="rounded-xl border border-border/50">
              <button type="button" onClick={() => setPreviewOpen((o) => !o)} aria-expanded={previewOpen} aria-controls={`${titleId}-firmware`}
                className="w-full flex items-center justify-between gap-2 px-3 py-2 text-sm font-medium hover:bg-muted/30 rounded-xl">
                <span className="inline-flex items-center gap-2"><FileCode2 className="w-4 h-4 text-sky-600 dark:text-sky-400" aria-hidden="true" /> Preview Firmware (<code className="font-mono text-xs">config.h</code> &amp; <code className="font-mono text-xs">.ino</code>)</span>
                <ChevronDown className={`w-4 h-4 transition-transform ${previewOpen ? 'rotate-180' : ''}`} aria-hidden="true" />
              </button>
              {previewOpen && (
                <div id={`${titleId}-firmware`} className="px-3 pb-3">
                  <FirmwareFilesPanel input={firmwareInput} profile={firmwareProfile} controllerId={values.assetId.trim() || null} />
                </div>
              )}
            </div>

            {/* ── Advanced & optional details (collapsed) ── */}
            <div className="rounded-xl border border-border/50">
              <button type="button" onClick={() => setAdvancedOpen((o) => !o)} aria-expanded={advancedOpen} aria-controls={`${titleId}-advanced`}
                className="w-full flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm font-medium hover:bg-muted/30 rounded-xl">
                <span>Advanced &amp; Optional Details</span>
                <span className="inline-flex items-center gap-2">
                  <span className="px-2 py-0.5 rounded-full border border-border/60 bg-muted/30 text-[11px] font-normal text-muted-foreground" data-testid="advanced-summary">
                    Board: {boardSummary} · Mode: {cfgMode === 'zero-touch' ? 'Zero-touch' : 'Manual'}
                  </span>
                  <ChevronDown className={`w-4 h-4 transition-transform ${advancedOpen ? 'rotate-180' : ''}`} aria-hidden="true" />
                </span>
              </button>
              <div id={`${titleId}-advanced`} hidden={!advancedOpen} className="px-3 pb-3 space-y-4">
                <fieldset className="grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-2">
                  <legend className={legend}>Controller</legend>
                  {field('model', 'Controller model', {
                    required: true,
                    hint: isEdit ? 'The model cannot be changed after registration.' : formatIoSummary(selectedModel?.io) ?? undefined,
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
                </fieldset>

                <fieldset className="grid grid-cols-1 sm:grid-cols-3 gap-x-3 gap-y-2">
                  <legend className={legend}>Project → Plant → Site</legend>
                  {field('projectId', 'Project', {
                    hint: tree?.scope === 'own' ? 'Projects available to your account.' : undefined,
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
                    children: (
                      <select id={`${titleId}-plantId`} value={values.plantId} onChange={changeLevel('plantId')} disabled={!values.projectId || (!plants.length && !keepPlant)} className={selectCls}>
                        <option value="">{!values.projectId ? 'Choose a project first' : !plants.length ? 'No plants in this project' : 'No plant'}</option>
                        {keepPlant && <option value={values.plantId}>{keepPlant}</option>}
                        {plants.map((p) => <option key={p.id} value={p.id} disabled={p.status === 'inactive' && p.id !== initial?.plantId}>{p.name} ({p.code}){p.status === 'inactive' ? ' — inactive' : ''}</option>)}
                      </select>
                    ),
                  })}
                  {field('siteId', 'Site', {
                    hint: noSitesHere ? 'No sites here yet: type the site / location name above.' : undefined,
                    children: (
                      <select id={`${titleId}-siteId`} value={values.siteId} onChange={changeLevel('siteId')} disabled={!values.projectId || (!sites.length && !keepSite)} className={selectCls}>
                        <option value="">{values.projectId ? 'Not listed — type a name' : 'Choose a project first'}</option>
                        {keepSite && <option value={values.siteId}>{keepSite}</option>}
                        {sites.map((s2) => <option key={s2.id} value={s2.id} disabled={s2.status === 'inactive' && s2.id !== initial?.siteId}>{s2.name} ({s2.code}){s2.status === 'inactive' ? ' — inactive' : ''}</option>)}
                      </select>
                    ),
                  })}
                  {linkedSite && (
                    <p className="sm:col-span-3 text-[11px] text-muted-foreground break-words">
                      Site location: {[linkedSite.address, linkedSite.coordinates ? `${linkedSite.coordinates.latitude.toFixed(5)}, ${linkedSite.coordinates.longitude.toFixed(5)}` : null].filter(Boolean).join(' · ') || 'No address or GPS position recorded'}
                    </p>
                  )}
                  {field('latitude', 'Latitude', { hint: 'Decimal degrees (controller position).' })}
                  {field('longitude', 'Longitude', { hint: 'Decimal degrees.' })}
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

                <fieldset className="grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-2">
                  <legend className={legend}>Board &amp; hardware identity</legend>
                  {field('boardProfileId', 'Board profile / hardware revision', {
                    className: 'sm:col-span-2',
                    hint: selectedProfile
                      ? `Pinout ${selectedProfile.pinoutHash.slice(0, 12)} — bootstrap refuses firmware built for another revision.`
                      : `None: the firmware uses the default ${hwMcu} pinout (no custom PCB profile).`,
                    children: (
                      <select id={`${titleId}-boardProfileId`} value={values.boardProfileId} onChange={set('boardProfileId')} disabled={!profiles} className={selectCls}>
                        <option value="">{profiles ? `No board profile — default ${hwMcu} pinout` : 'Loading…'}</option>
                        {profiles && profilesForHardware(profiles, mcuFilter, modemFilter, values.boardProfileId).map((p) => (
                          <option key={p.id} value={p.id}>{p.code} {p.hardwareRevision} · {p.mcu} + {p.modem}{p.isDefault ? ' (default)' : ''}{p.status === 'archived' ? ' — archived' : ''}</option>
                        ))}
                      </select>
                    ),
                  })}
                  {showMac
                    ? field('macAddress', identity.macLabel, { hint: identity.macHint })
                    : <p className="text-[11px] text-muted-foreground self-center" data-testid="mac-not-needed">MAC not needed: the {hwMcu} has no Wi-Fi MAC and bootstraps with IMEI + SIM ICCID.</p>}
                  {field('simIccid', 'SIM ICCID', { hint: identity.iccidHint })}
                  {field('apn', 'APN', { hint: 'Returned to the device at bootstrap.' })}
                </fieldset>

                <div className="space-y-1.5">
                  <p className={legend}>Provisioning</p>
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
                </div>

                <fieldset className="grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-2">
                  <legend className={legend}>SIM &amp; versions</legend>
                  {field('simNumber', 'SIM number')}
                  {field('simProvider', 'SIM provider')}
                  {field('hardwareVersion', 'Hardware version')}
                  {field('firmwareVersion', 'Firmware version', { hint: 'As installed. The dashboard shows the version the controller reports.' })}
                </fieldset>

                <fieldset className="grid grid-cols-1 gap-y-2">
                  <legend className={legend}>Notes</legend>
                  {field('description', 'Description', {
                    children: <input id={`${titleId}-description`} value={values.description} onChange={set('description')} className={inputCls} />,
                  })}
                  {field('installationNotes', 'Installation notes', {
                    children: <textarea id={`${titleId}-installationNotes`} rows={2} value={values.installationNotes} onChange={set('installationNotes')} className={`${inputCls} resize-y`} />,
                  })}
                </fieldset>
              </div>
            </div>

            {!isEdit && (
              <p className="flex items-start gap-2 text-[11px] text-muted-foreground">
                <KeyRound className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden="true" />
                {canArm && autoArm
                  ? 'No MQTT credentials are shown here. The device receives its own password over the bootstrap API while armed; manual devices use "Issue credentials" in the Registry instead.'
                  : 'Registering creates the controller record only. No MQTT credentials are issued here, so the controller cannot connect until it is armed or credentials are issued separately.'}
              </p>
            )}
          </div>

          <footer className="px-5 py-3 border-t border-border/50 space-y-3">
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
        )}
      </div>
    </div>
  );
}
