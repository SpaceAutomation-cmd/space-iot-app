'use client';

/**
 * 4G Industrial Controllers — monitoring listing (Stage D1) + registration (D3.1).
 *
 * Data: GET /api/controllers (owner-scoped by the backend) + authorized Socket.io room
 * updates. Registration creates/edits the controller RECORD only (no MQTT credentials are
 * issued or shown). No commands or MQTT access exist on this page.
 * Plug & Approve: engineers / admins also get a "Pending devices" view (devices that bootstrapped
 * with a valid batch token but are not registered yet) with a live count badge.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useDispatch, useSelector } from 'react-redux';
import { motion } from 'framer-motion';
import { Activity, AlertTriangle, CheckCircle2, ClipboardList, Cpu, Plus, PlugZap, RefreshCw, Search, SlidersHorizontal, Radio, X } from 'lucide-react';
import { MainLayout } from '@/components/MainLayout';
import { RoleGuard } from '@/components/RoleGuard';
import { useRole } from '@/hooks/useRole';
import { AppDispatch, RootState } from '@/store/store';
import { controllerRemoved, fetchControllers } from '@/store/slices/controllerSlice';
import { canDeleteControllers, canManageControllers, describeCredentials, formatIoSummary, matchesAnyField } from '@/lib/controllerRegistry';
import { CredentialsDialog, CredentialsTarget } from '@/components/controllers/CredentialsDialog';
import { deleteControllerApi } from '@/lib/controllerRegistryApi';
import { ControllerRegistry, DeleteControllerDialog, RegistryRow } from '@/components/controllers/ControllerRegistry';
import { RegisterControllerModal } from '@/components/controllers/RegisterControllerModal';
import { useControllerListSocket, MAX_CONTROLLER_ROOMS } from '@/hooks/useControllerListSocket';
import { useMonotonicNow } from '@/hooks/useMonotonicNow';
import {
  countLinkStates, currentAgeMs, formatAge, formatSignal, formatUptime, linkStateFromAge,
} from '@/lib/controllerStatus';
import { ControllerSummaryCards, LinkFilter } from '@/components/controllers/ControllerSummaryCards';
import { ControllerList, ControllerListSkeleton, ControllerRow } from '@/components/controllers/ControllerList';
import { ControllerConfigBanner } from '@/components/controllers/ControllerConfigBanner';
import { HierarchyScopeFilter } from '@/components/hierarchy/HierarchyScopeFilter';
import { armedMinutesLeft, canManageProvisioning, effectiveStatus } from '@/lib/provisioning';
import { ArmProvisioningDialog, ProvisioningTarget, ResetProvisioningDialog } from '@/components/fleet/ProvisioningDialogs';
import { BulkImportModal } from '@/components/fleet/BulkImportModal';
import { FileUp } from 'lucide-react';
import { fetchHierarchyTree, hierarchyScopeReset } from '@/store/slices/hierarchySlice';
import { isScoped, matchesScope, scopeLabel } from '@/lib/hierarchy';
import { PendingDevicesInbox } from '@/components/fleet/PendingDevicesInbox';
import { usePendingInbox } from '@/hooks/usePendingInbox';
import { badgeText } from '@/lib/pendingInbox';

/** REST refresh while live updates are unavailable (socket down or rooms over the cap). */
const FALLBACK_REFRESH_MS = 30_000;

const FILTER_OPTIONS: Array<{ value: LinkFilter; label: string }> = [
  { value: 'all', label: 'All statuses' },
  { value: 'live', label: 'Online' },
  { value: 'stale', label: 'Stale' },
  { value: 'offline', label: 'Offline' },
  { value: 'provisioning', label: 'Awaiting telemetry' },
];

function ControllersListing() {
  const dispatch = useDispatch<AppDispatch>();
  const { entries: allEntries, thresholds, loading, loaded, error, lastLoadedAt } = useSelector((s: RootState) => s.controllers);
  // Phase 2B: global Project → Plant → Site filter (shared with the Dashboard).
  const { scope, tree } = useSelector((s: RootState) => s.hierarchy);
  const entries = useMemo(() => allEntries.filter((e) => matchesScope(e.device.controller?.registration, scope)), [allEntries, scope]);
  const scopeText = scopeLabel(scope, tree);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<LinkFilter>('all');
  const nowMono = useMonotonicNow(1000);
  const { role, canAccessModule } = useRole();
  const canManage = canManageControllers(role);   // UI hint only; the backend enforces roles
  const canDelete = canDeleteControllers(role);   // admin / super_admin; the backend enforces it
  const [view, setView] = useState<'monitoring' | 'registry' | 'pending'>('monitoring');
  const [editor, setEditor] = useState<{ deviceId?: string } | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Snapshot taken when the dialog opens, so list refreshes cannot change it mid-flow.
  const [credTarget, setCredTarget] = useState<CredentialsTarget | null>(null);
  // Fleet commissioning (engineer / admin / super_admin; backend-enforced).
  const canProvision = canManageProvisioning(role);
  // Plug & Approve inbox and bulk CSV import belong to the Fleet Provisioning module (Admin Panel
  // permissions; backend-enforced). Arm / reset stay here: they act on this screen's controllers.
  const canUseProvisioning = canProvision && canAccessModule('scada.provisioning');
  const [armTarget, setArmTarget] = useState<ProvisioningTarget | null>(null);
  const [resetTarget, setResetTarget] = useState<ProvisioningTarget | null>(null);
  const [bulkOpen, setBulkOpen] = useState(false);
  const recoveryCount = useMemo(() => allEntries.filter((e) => e.device.controller.recoveryRequestedAt).length, [allEntries]);
  // Plug & Approve inbox (polls + live room; only for engineering roles).
  const pendingInbox = usePendingInbox(canUseProvisioning);
  const pendingBadge = badgeText(pendingInbox.count);
  const isPending = view === 'pending' && canUseProvisioning;

  // Initial load (read-only GET — never sends anything to a controller).
  useEffect(() => { dispatch(fetchControllers()); }, [dispatch]);

  // Live rooms for every controller (not only the filtered ones), so changing the filter is instant.
  const deviceIds = useMemo(() => allEntries.map((e) => e.device._id), [allEntries]);
  const socket = useControllerListSocket(deviceIds);

  // Safe refresh fallback: only while live updates are not covering every controller.
  const needsFallback = !socket.connected || socket.overflowCount > 0;
  useEffect(() => {
    if (!needsFallback || !loaded) return;
    const id = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      dispatch(fetchControllers());
    }, FALLBACK_REFRESH_MS);
    return () => clearInterval(id);
  }, [needsFallback, loaded, dispatch]);

  const rows: ControllerRow[] = useMemo(() => entries.map((e) => {
    const ageMs = currentAgeMs(e.ageAnchor, nowMono);
    return {
      id: e.device._id,
      name: e.device.name,
      model: e.device.controller?.model ?? '4G I/O controller',
      controllerId: e.live.controllerId ?? e.device.controller?.controllerId ?? '—',
      assetId: e.device.controller?.assetId ?? null,
      link: linkStateFromAge(ageMs, thresholds),
      ageMs,
      lastTelemetryAt: e.live.lastTelemetryAt,
      signal: formatSignal(e.signal),
      firmware: e.live.firmwareVersion ?? null,
      uptime: formatUptime(e.live.state?.uptimeS),
    };
  }), [entries, nowMono, thresholds]);

  const counts = useMemo(() => countLinkStates(rows.map((r) => r.link)), [rows]);
  const visible = useMemo(
    () => rows.filter((r) => (filter === 'all' || r.link === filter) && matchesAnyField(search, [r.name, r.assetId, r.controllerId])),
    [rows, filter, search]
  );

  // Registry view: registration data + the same real link state (never a faked status).
  const linkById = useMemo(() => new Map(rows.map((r) => [r.id, r])), [rows]);
  const registryRows: RegistryRow[] = useMemo(() => entries.map((e) => {
    const d = e.device;
    const reg = d.controller?.registration;
    const live = linkById.get(d._id);
    return {
      id: d._id,
      name: d.name,
      assetId: d.controller?.assetId ?? null,
      model: d.controller?.model || '—',
      io: formatIoSummary(d.controller?.io),
      imei: d.gsm?.imei ?? null,
      project: [reg?.project, reg?.plantName].filter(Boolean).join(' › ') || null,
      site: reg?.siteName || null,
      link: live?.link ?? 'provisioning',
      ageMs: live?.ageMs ?? null,
      registeredAt: reg?.registeredAt ?? d.createdAt,
      credentials: describeCredentials(d.controller?.credentialsIssuedAt, d.controller?.credentialsRotatedAt),
      presence: e.live.presence,
      provisioning: (() => {
        const status = effectiveStatus(d.controller);
        return {
          status, minutesLeft: armedMinutesLeft(status, d.controller.provisioningArmedUntil),
          recoveryRequestedAt: d.controller.recoveryRequestedAt ?? null, hardwareRevision: d.controller.hardwareRevision ?? null,
        };
      })(),
    };
  }), [entries, linkById]);
  const visibleRegistry = useMemo(
    () => registryRows.filter((r) => (filter === 'all' || r.link === filter)
      && matchesAnyField(search, [r.name, r.assetId, r.imei, r.project, r.site])),
    [registryRows, filter, search]
  );

  const editingDevice = editor?.deviceId ? allEntries.find((e) => e.device._id === editor.deviceId)?.device : undefined;
  const deleting = deleteId ? registryRows.find((r) => r.id === deleteId) : undefined;
  const closeEditor = useCallback(() => setEditor(null), []);
  const onSaved = useCallback((message: string) => {
    setEditor(null);
    setNotice(message);
    setView('registry');
    dispatch(fetchControllers());
    dispatch(fetchHierarchyTree());   // node counts changed
  }, [dispatch]);
  const openCredentials = (id: string) => {
    const row = registryRows.find((r) => r.id === id);
    const dev = allEntries.find((e) => e.device._id === id)?.device;
    if (row) setCredTarget({ id: row.id, name: row.name, assetId: row.assetId, issued: row.credentials.issued, boardProfileId: dev?.controller.boardProfileId ?? null, apn: dev?.controller.apn ?? null });
  };
  const provisioningTarget = (id: string): ProvisioningTarget | null => {
    const dev = allEntries.find((e) => e.device._id === id)?.device;
    return dev ? {
      id, name: dev.name, assetId: dev.controller.assetId ?? null, imei: dev.gsm?.imei ?? null,
      macAddress: dev.controller.macAddress ?? null, simIccid: dev.controller.simIccid ?? null, recoveryRequestedAt: dev.controller.recoveryRequestedAt ?? null,
    } : null;
  };
  const refreshList = useCallback(() => { dispatch(fetchControllers()); }, [dispatch]);
  // After an approval / rejection: the new controller appears in the list and the hierarchy counts change.
  const onPendingChanged = useCallback(() => { dispatch(fetchControllers()); dispatch(fetchHierarchyTree()); }, [dispatch]);
  const closeCredentials = useCallback(() => setCredTarget(null), []);
  const cancelDelete = useCallback(() => { if (!deleteBusy) { setDeleteId(null); setDeleteError(null); } }, [deleteBusy]);
  const confirmDelete = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    setDeleteError(null);
    const r = await deleteControllerApi(deleting.id);
    setDeleteBusy(false);
    // 404 = already deleted (e.g. by another admin): treat as done and drop it from the list.
    if (!r.ok && r.status !== 404) { setDeleteError(r.message); return; }
    setDeleteId(null);
    dispatch(controllerRemoved(deleting.id));   // immediate; the refetch below confirms
    setNotice(`Controller "${deleting.name}" deleted.${r.ok ? ` ${r.data.brokerNote}` : ''}`);
    dispatch(fetchControllers());
  };
  const isRegistry = view === 'registry';
  const viewTabs = ([['monitoring', 'Monitoring', Activity], ['registry', 'Registry', ClipboardList], ['pending', 'Pending devices', PlugZap]] as const)
    .filter(([key]) => key !== 'pending' || canUseProvisioning);
  const shownCount = isRegistry ? visibleRegistry.length : visible.length;

  const lastLoadedAge = lastLoadedAt ? formatAge(Date.now() - new Date(lastLoadedAt).getTime()) : null;
  const firstLoad = !loaded && (loading || !error);
  const blockingError = !loaded && !!error;

  return (
    <div className="space-y-6">
      {/* ── Header ───────────────────────────────────────────────────── */}
      <motion.div
        className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4"
        initial={{ opacity: 0, y: -12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
      >
        <div>
          <div className="flex items-center gap-3 mb-1">
            <div className="relative">
              <div className="absolute inset-0 bg-gradient-to-br from-brand-500 to-cyan-500 rounded-xl blur-lg opacity-40" />
              <div className="relative p-2.5 bg-gradient-to-br from-brand-500/10 to-cyan-500/10 rounded-xl border border-brand-500/20">
                <Cpu className="h-6 w-6 text-brand-600 dark:text-brand-400" />
              </div>
            </div>
            {/* Solid colour on purpose: the `bg-clip-text text-transparent from-foreground` gradient
                pattern used elsewhere renders invisible (the theme's `foreground` colour resolves to a
                bare HSL triplet, which is not a valid gradient colour stop). */}
            <h1 className="text-2xl sm:text-3xl font-bold text-foreground">
              4G Industrial Controllers
            </h1>
          </div>
          <p className="text-muted-foreground sm:ml-[52px]">Cellular I/O controllers — monitoring and registration</p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <span
            className="inline-flex items-center gap-2 text-xs text-muted-foreground"
            title={socket.connected
              ? `Live updates for ${socket.joinedCount} controller(s)`
              : `Live updates unavailable — refreshing every ${FALLBACK_REFRESH_MS / 1000} s`}
          >
            <Radio className={`w-3.5 h-3.5 ${socket.connected ? 'text-emerald-700 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-400'}`} aria-hidden="true" />
            {socket.connected ? 'Live' : 'Reconnecting…'}
            {lastLoadedAge && <span className="hidden sm:inline">· Updated {lastLoadedAge}</span>}
          </span>
          <button
            type="button"
            onClick={() => dispatch(fetchControllers())}
            disabled={loading}
            className="flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-xl border border-border/50 bg-card/80 hover:border-brand-500/40 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            Refresh
          </button>
          {canUseProvisioning && (
            <button
              type="button"
              onClick={() => setBulkOpen(true)}
              className="flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-xl border border-border/50 bg-card/80 hover:border-brand-500/40 transition-colors"
            >
              <FileUp className="w-4 h-4" aria-hidden="true" /> Bulk import CSV
            </button>
          )}
          {canManage && (
            <button
              type="button"
              onClick={() => setEditor({})}
              className="flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-xl bg-gradient-to-r from-brand-500 to-cyan-500 text-white hover:shadow-lg hover:shadow-brand-500/25 transition-shadow"
            >
              <Plus className="w-4 h-4" aria-hidden="true" />
              Register 4G Controller
            </button>
          )}
        </div>
      </motion.div>

      {notice && (
        <div role="status" className="flex items-center justify-between gap-3 px-4 py-3 rounded-xl border border-emerald-500/25 bg-emerald-500/5 text-sm">
          <span className="flex items-center gap-2 text-emerald-700 dark:text-emerald-400">
            <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" /> {notice}
          </span>
          <button type="button" onClick={() => setNotice(null)} aria-label="Dismiss" className="p-1 rounded-lg text-muted-foreground hover:text-foreground">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {recoveryCount > 0 && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 rounded-xl border border-red-500/30 bg-red-500/5 text-sm">
          <span className="flex items-center gap-2 text-red-700 dark:text-red-400">
            <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
            {recoveryCount} controller{recoveryCount === 1 ? ' has' : 's have'} requested recovery (already provisioned, asked for credentials again — e.g. lost NVS or a swapped board).
            {canProvision ? ' Review and use Reset provisioning.' : ' Ask an engineer to reset provisioning.'}
          </span>
          <button type="button" onClick={() => setView('registry')} className="text-xs font-semibold underline underline-offset-2">Show in registry</button>
        </div>
      )}

      {canUseProvisioning && pendingInbox.count > 0 && !isPending && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 rounded-xl border border-brand-500/30 bg-brand-500/5 text-sm">
          <span className="flex items-center gap-2 text-brand-700 dark:text-brand-300">
            <PlugZap className="w-4 h-4 shrink-0" aria-hidden="true" />
            {pendingInbox.count} new controller{pendingInbox.count === 1 ? ' is' : 's are'} waiting for approval.
          </span>
          <button type="button" onClick={() => setView('pending')} className="text-xs font-semibold underline underline-offset-2">Review pending devices</button>
        </div>
      )}

      {blockingError ? (
        /* ── Error state (nothing loaded yet) ─────────────────────────── */
        <div role="alert" className="flex flex-col items-center justify-center text-center py-16 px-6 rounded-2xl border border-red-500/25 bg-red-500/5">
          <AlertTriangle className="w-10 h-10 text-red-700 dark:text-red-400 mb-3" aria-hidden="true" />
          <h2 className="text-base font-semibold mb-1">Could not load controllers</h2>
          <p className="text-sm text-muted-foreground max-w-md mb-5">{error?.message}</p>
          <div className="flex gap-3">
            <button
              type="button"
              onClick={() => dispatch(fetchControllers())}
              disabled={loading}
              className="px-4 py-2 text-sm font-medium rounded-xl bg-gradient-to-r from-brand-500 to-cyan-500 text-white disabled:opacity-50"
            >
              {loading ? 'Retrying…' : 'Retry'}
            </button>
            {error?.status === 401 && (
              <Link href="/login?redirect=%2Fscada%2Fcontrollers" className="px-4 py-2 text-sm font-medium rounded-xl border border-border/50">
                Sign in
              </Link>
            )}
          </div>
        </div>
      ) : (
        <>
          {/* Refresh failed but we still have data — keep showing it, clearly flagged. */}
          {error && loaded && (
            <div role="status" className="flex items-center justify-between gap-3 px-4 py-3 rounded-xl border border-amber-500/25 bg-amber-500/5 text-sm">
              <span className="flex items-center gap-2 text-amber-700 dark:text-amber-400">
                <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
                {error.message} Showing the last loaded data.
              </span>
              <button type="button" onClick={() => dispatch(fetchControllers())} disabled={loading} className="text-xs font-semibold underline underline-offset-2 disabled:opacity-50">
                Retry
              </button>
            </div>
          )}

          {/* Server switches (audit P1-7): why everything is offline / commands are refused. */}
          <ControllerConfigBanner />

          {firstLoad ? (
            <>
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                {[0, 1, 2, 3].map((i) => <div key={i} className="h-[76px] bg-card/50 rounded-xl border border-border/30 animate-pulse" />)}
              </div>
              <ControllerListSkeleton />
            </>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <HierarchyScopeFilter />
                {isScoped(scope) && (
                  <p className="text-xs text-muted-foreground" role="status">
                    Showing {entries.length} of {allEntries.length} controllers{scopeText ? ` in ${scopeText}` : ''}.
                  </p>
                )}
              </div>
              <ControllerSummaryCards counts={counts} active={filter} onSelect={setFilter} />

              {/* ── Controls ──────────────────────────────────────────── */}
              <div role="group" aria-label="View" className="inline-flex flex-wrap rounded-xl border border-border/50 bg-card/60 p-1">
                {viewTabs.map(([key, label, Icon]) => (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={view === key}
                    onClick={() => setView(key)}
                    className={`flex items-center gap-2 px-3 py-1.5 text-sm rounded-lg transition-colors ${view === key ? 'bg-brand-500/15 text-brand-600 dark:text-brand-400 font-medium' : 'text-muted-foreground hover:text-foreground'}`}
                  >
                    <Icon className="w-4 h-4" aria-hidden="true" /> {label}
                    {key === 'pending' && pendingBadge && (
                      <span className="min-w-[1.25rem] px-1.5 py-0.5 rounded-full bg-brand-500 text-white text-[10px] font-semibold leading-none tabular-nums" aria-label={`${pendingInbox.count} waiting`}>{pendingBadge}</span>
                    )}
                  </button>
                ))}
              </div>
              {isPending ? (
                <PendingDevicesInbox inbox={pendingInbox} onChanged={onPendingChanged} />
              ) : (
              <>
              <div className="flex flex-col sm:flex-row gap-3">
                <div className="relative flex-1">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground pointer-events-none" aria-hidden="true" />
                  <input
                    type="search"
                    aria-label={isRegistry ? 'Search registered controllers' : 'Search controllers by name or controller ID'}
                    placeholder={isRegistry ? 'Search by name, Controller ID, IMEI, project or site…' : 'Search by name or controller ID…'}
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    className="w-full pl-9 pr-4 py-2 text-sm bg-card/80 border border-border/50 rounded-xl focus:border-brand-500/40 focus:ring-1 focus:ring-brand-500/20 outline-none transition-colors"
                  />
                </div>
                <div className="relative">
                  <SlidersHorizontal className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground pointer-events-none" aria-hidden="true" />
                  <select
                    aria-label="Filter by status"
                    value={filter}
                    onChange={(e) => setFilter(e.target.value as LinkFilter)}
                    className="pl-9 pr-8 py-2 text-sm bg-card/80 border border-border/50 rounded-xl focus:border-brand-500/40 focus:ring-1 focus:ring-brand-500/20 outline-none transition-colors appearance-none cursor-pointer text-foreground dark:[color-scheme:dark]"
                  >
                    {FILTER_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </div>
              </div>

              {socket.overflowCount > 0 && (
                <p className="text-xs text-muted-foreground">
                  Live updates cover the first {MAX_CONTROLLER_ROOMS} controllers; the remaining {socket.overflowCount} refresh every {FALLBACK_REFRESH_MS / 1000} s.
                </p>
              )}

              {/* ── List / empty states ───────────────────────────────── */}
              {allEntries.length === 0 ? (
                <div className="flex flex-col items-center justify-center text-center py-20 rounded-2xl border border-dashed border-border/50">
                  <Cpu className="w-10 h-10 text-muted-foreground/40 mb-3" aria-hidden="true" />
                  <h2 className="text-base font-semibold mb-1">No 4G controllers yet</h2>
                  <p className="text-sm text-muted-foreground max-w-sm">
                    {canManage
                      ? 'Register a 4G controller to add it to SCADA. Controllers you register appear here.'
                      : 'Controllers you own appear here once they have been registered.'}
                  </p>
                  {canManage && (
                    <button type="button" onClick={() => setEditor({})} className="mt-4 flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-xl bg-gradient-to-r from-brand-500 to-cyan-500 text-white">
                      <Plus className="w-4 h-4" aria-hidden="true" /> Register 4G Controller
                    </button>
                  )}
                </div>
              ) : shownCount === 0 ? (
                <div className="flex flex-col items-center justify-center text-center py-16 rounded-2xl border border-dashed border-border/50">
                  <Search className="w-8 h-8 text-muted-foreground/40 mb-3" aria-hidden="true" />
                  <h2 className="text-base font-semibold mb-1">No matching controllers</h2>
                  <p className="text-sm text-muted-foreground mb-4">Try a different search, status, project, plant or site filter.</p>
                  <button
                    type="button"
                    onClick={() => { setSearch(''); setFilter('all'); dispatch(hierarchyScopeReset()); }}
                    className="text-xs font-semibold underline underline-offset-2"
                  >
                    Clear filters
                  </button>
                </div>
              ) : isRegistry ? (
                <ControllerRegistry
                  rows={visibleRegistry}
                  canManage={canManage}
                  onEdit={(id) => setEditor({ deviceId: id })}
                  canDelete={canDelete}
                  onDelete={(id) => { setDeleteError(null); setDeleteId(id); }}
                  onCredentials={openCredentials}
                  canProvision={canProvision}
                  onArm={(id) => setArmTarget(provisioningTarget(id))}
                  onReset={(id) => setResetTarget(provisioningTarget(id))}
                />
              ) : (
                <ControllerList rows={visible} />
              )}
              </>
              )}
            </>
          )}
        </>
      )}

      {editor && canManage && (editor.deviceId === undefined || editingDevice) && (
        <RegisterControllerModal device={editingDevice} onClose={closeEditor} onSaved={onSaved} />
      )}
      {armTarget && canProvision && (
        <ArmProvisioningDialog target={armTarget} onClose={() => setArmTarget(null)} onDone={(m) => { setArmTarget(null); setNotice(m); dispatch(fetchControllers()); }} />
      )}
      {resetTarget && canProvision && (
        <ResetProvisioningDialog target={resetTarget} onClose={() => setResetTarget(null)} onDone={(m) => { setResetTarget(null); setNotice(m); dispatch(fetchControllers()); }} />
      )}
      {bulkOpen && canUseProvisioning && (
        <BulkImportModal onClose={() => setBulkOpen(false)} onImported={(n) => { setNotice(`${n} controller${n === 1 ? '' : 's'} imported.`); setView('registry'); dispatch(fetchControllers()); }} />
      )}
      {credTarget && canManage && (
        <CredentialsDialog target={credTarget} onIssued={refreshList} onClose={closeCredentials} />
      )}
      {deleting && canDelete && (
        <DeleteControllerDialog
          name={deleting.name}
          assetId={deleting.assetId}
          controllerId={entries.find((e) => e.device._id === deleting.id)?.device.controller.controllerId ?? null}
          busy={deleteBusy}
          error={deleteError}
          onCancel={cancelDelete}
          onConfirm={confirmDelete}
        />
      )}
    </div>
  );
}

export default function ControllersPage() {
  return (
    <MainLayout>
      {/* Container wraps the guard so the "Access Restricted" state gets the same page padding. */}
      <div className="container mx-auto px-4 py-6 md:py-8 max-w-7xl">
        <RoleGuard permission="scada" subpage="controllers" showDenied>
          <ControllersListing />
        </RoleGuard>
      </div>
    </MainLayout>
  );
}
