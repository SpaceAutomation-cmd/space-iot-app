'use client';

/**
 * 4G controller (ESP32 + EC200U) detail dashboard.
 *
 * Data: GET /api/controllers/:id and GET /api/controllers/:id/telemetry (owner-scoped by the
 * backend; 404 for not found / not owned) + the D1 authenticated socket hook for live room
 * updates. Control roles additionally get channel configuration and confirmed DO commands
 * (POST /commands — backend-gated by CONTROLLER_COMMANDS_ENABLED and a live link). No AO
 * setpoints, credentials or MQTT access exist here.
 * Phase 2A: open process alarms (live via `controllerAlarm`; Acknowledge for control roles),
 * alarm rules in the channel dialog (engineers / admins) and engineering-unit trends.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useDispatch, useSelector } from 'react-redux';
import { AlertTriangle, ArrowLeft, Clock, RefreshCw, RotateCcw, SearchX, ShieldAlert, SlidersHorizontal, Trash2 } from 'lucide-react';
import { canConfigureInterlocks, evaluateInterlocks } from '@/lib/controllerInterlocks';
import { InterlockConfigDialog } from '@/components/controllers/detail/InterlockConfigDialog';
import { ControllerExportPanel } from '@/components/controllers/detail/ControllerExportPanel';
import { MainLayout } from '@/components/MainLayout';
import { RoleGuard } from '@/components/RoleGuard';
import { AppDispatch, RootState } from '@/store/store';
import {
  controllerCommandUpdated, controllerRemoved, fetchControllerAlarms, fetchControllerCommands, fetchControllerDetail, fetchControllerHistory,
} from '@/store/slices/controllerSlice';
import { useRole } from '@/hooks/useRole';
import { canDeleteControllers, canManageControllers } from '@/lib/controllerRegistry';
import { deleteControllerApi } from '@/lib/controllerRegistryApi';
import { DeleteControllerDialog } from '@/components/controllers/ControllerRegistry';
import { analogReading, effectiveIoCounts, formatSupply, ioSections, ioSummary, openCommandFor, outputControlBlock } from '@/lib/controllerChannels';
import { ControllerAlarm, canAcknowledgeAlarms, canConfigureAlarms } from '@/lib/controllerAlarms';
import { buildEngineeringSeries, buildTrendSeries } from '@/lib/controllerTrends';
import { ControllerAlarmsPanel } from '@/components/controllers/ControllerAlarmsPanel';
import { COMMAND_STATUS_LABELS } from '@/lib/controllerCommands';
import { ChannelConfigDialog } from '@/components/controllers/detail/ChannelConfigDialog';
import { OutputCommandDialog, OutputCommandTarget } from '@/components/controllers/detail/OutputCommandDialog';
import { useControllerListSocket } from '@/hooks/useControllerListSocket';
import { useMonotonicNow } from '@/hooks/useMonotonicNow';
import {
  appendLivePoint, currentAgeMs, formatAge, formatSignal, formatUptime,
  HISTORY_RANGES, HistoryRangeKey, linkStateFromAge, RESTART_BANNER_WINDOW_MS,
} from '@/lib/controllerStatus';
import { ControllerDetailHeader } from '@/components/controllers/detail/ControllerDetailHeader';
import { DigitalIoPanel } from '@/components/controllers/detail/DigitalIoPanel';
import { AnalogPanel } from '@/components/controllers/detail/AnalogPanel';
import { AiHistoryChart, AiLiveTrend } from '@/components/controllers/detail/AiTrendCharts';
import { DioHistoryStrip } from '@/components/controllers/detail/DioHistoryStrip';
import { ControllerDetailSkeleton, DeviceInfoPanel, DiagnosticsPanel } from '@/components/controllers/detail/InfoPanels';
import { ControllerConfigBanner } from '@/components/controllers/ControllerConfigBanner';
import { CommandHistoryPanel } from '@/components/controllers/detail/CommandHistoryPanel';

const OBJECT_ID = /^[0-9a-fA-F]{24}$/;
const FALLBACK_REFRESH_MS = 30_000;
const LIVE_BUFFER_MAX = 300; // ≈10 min at the firmware's 2 s telemetry interval

/** Raw live sample (terminal volts); converted to engineering units for the chart. */
interface LiveSample { t: number; aiV: number[] }

function BackLink() {
  return (
    <Link href="/scada/controllers" className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors">
      <ArrowLeft className="w-4 h-4" aria-hidden="true" /> 4G Controllers
    </Link>
  );
}

function NotFound() {
  return (
    <div className="flex flex-col items-center justify-center text-center py-20 rounded-2xl border border-dashed border-border/50">
      <SearchX className="w-10 h-10 text-muted-foreground/50 mb-3" aria-hidden="true" />
      <h1 className="text-base font-semibold mb-1">Controller not found</h1>
      <p className="text-sm text-muted-foreground max-w-sm mb-5">
        This controller does not exist or is not available to your account.
      </p>
      <Link href="/scada/controllers" className="px-4 py-2 text-sm font-medium rounded-xl border border-border/50 hover:border-brand-500/40">
        Back to 4G Controllers
      </Link>
    </div>
  );
}

function ControllerDetail({ id }: { id: string }) {
  const dispatch = useDispatch<AppDispatch>();
  const detail = useSelector((s: RootState) => s.controllers.detail);
  const thresholds = useSelector((s: RootState) => s.controllers.thresholds);
  const entry = useSelector((s: RootState) => s.controllers.entries.find((e) => e.device._id === id));
  const history = useSelector((s: RootState) => s.controllers.history[id]);
  const commands = useSelector((s: RootState) => s.controllers.commands[id]);
  const alarmState = useSelector((s: RootState) => s.controllers.alarms);
  const deviceAlarms = useMemo(() => alarmState.items.filter((a) => a.deviceId === id), [alarmState.items, id]);
  const [rangeKey, setRangeKey] = useState<HistoryRangeKey>('1h');
  const nowMono = useMonotonicNow(1000);
  const { role, canAccessModule } = useRole();
  const canControl = canManageControllers(role);   // UI hint only; the backend enforces roles
  // Exports call /api/reports/controllers/*, which needs the 4G Controller Reports module.
  const canExport = canAccessModule('reports.controllers');
  const canAckAlarms = canAcknowledgeAlarms(role);
  const canEditAlarms = canConfigureAlarms(role);
  const canEditInterlocks = canConfigureInterlocks(role);   // engineer / admin / super_admin (backend-enforced)
  const [interlocksOpen, setInterlocksOpen] = useState(false);
  const [channelsOpen, setChannelsOpen] = useState(false);
  const [commandTarget, setCommandTarget] = useState<OutputCommandTarget | null>(null);
  const canDelete = canDeleteControllers(role);   // admin / super_admin; the backend enforces it
  const router = useRouter();
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleted, setDeleted] = useState(false);
  const cancelDelete = useCallback(() => { if (!deleteBusy) { setDeleteOpen(false); setDeleteError(null); } }, [deleteBusy]);
  const confirmDelete = async () => {
    setDeleteBusy(true);
    setDeleteError(null);
    const r = await deleteControllerApi(id);
    setDeleteBusy(false);
    if (!r.ok && r.status !== 404) { setDeleteError(r.message); return; }   // 404 = already deleted
    setDeleted(true);
    setDeleteOpen(false);
    router.replace('/scada/controllers');
    dispatch(controllerRemoved(id));
  };

  const isCurrent = detail.id === id;
  const notFound = isCurrent && detail.error?.status === 404;

  // Read-only loads. Never sends anything to the controller.
  const loadDetail = useCallback(() => { dispatch(fetchControllerDetail(id)); }, [dispatch, id]);
  const loadHistory = useCallback(() => { dispatch(fetchControllerHistory({ id, rangeKey })); }, [dispatch, id, rangeKey]);
  const loadAlarms = useCallback(() => { dispatch(fetchControllerAlarms()); }, [dispatch]);
  useEffect(() => { loadDetail(); }, [loadDetail]);

  const confirmed = isCurrent && detail.loaded && !!entry; // backend confirmed access (owner)
  useEffect(() => { if (confirmed) loadHistory(); }, [confirmed, loadHistory]);
  // Read-only command audit, loaded once; afterwards kept current by controllerCommandUpdate events.
  useEffect(() => { if (confirmed) dispatch(fetchControllerCommands(id)); }, [confirmed, dispatch, id]);
  // Open alarms, loaded once; afterwards kept current by controllerAlarm events.
  useEffect(() => { if (confirmed) loadAlarms(); }, [confirmed, loadAlarms]);

  // Live room updates via the existing D1 hook — joined only after the backend returned the
  // controller (ownership is still re-checked server-side on join).
  const roomIds = useMemo(() => (confirmed ? [id] : []), [confirmed, id]);
  const socket = useControllerListSocket(roomIds);

  // Safe refresh fallback while live updates are unavailable.
  useEffect(() => {
    if (!confirmed || socket.connected) return;
    const t = setInterval(() => { if (!document.hidden) { loadDetail(); loadAlarms(); } }, FALLBACK_REFRESH_MS);
    return () => clearInterval(t);
  }, [confirmed, socket.connected, loadDetail, loadAlarms]);

  // Live trend buffer: ONLY values received over the socket while this page is open.
  const [liveRaw, setLiveRaw] = useState<LiveSample[]>([]);
  const lastLiveRef = useRef<string | null>(null);
  useEffect(() => { setLiveRaw([]); lastLiveRef.current = null; }, [id]);
  const liveTelemetryAt = entry?.ageAnchor?.ageMs === 0 ? entry.live.lastTelemetryAt : null;
  useEffect(() => {
    if (!entry || !liveTelemetryAt || liveTelemetryAt === lastLiveRef.current) return;
    lastLiveRef.current = liveTelemetryAt;
    const t = Date.parse(liveTelemetryAt);
    const ai = entry.live.state?.aiV ?? [];
    if (!Number.isFinite(t)) return;
    const val = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : Number.NaN);
    setLiveRaw((buf) => appendLivePoint(buf, { t, aiV: ai.map(val) }, LIVE_BUFFER_MAX));
  }, [entry, liveTelemetryAt]);

  // Engineering-unit series (tag + unit labels, alarm limit lines) for both charts.
  const aiChannels = entry?.device.controller.channels?.ai;
  // The controller's own I/O counts (0-to-N per type), or the model's 4/4/2/2 for older controllers.
  const aiCount = effectiveIoCounts(entry?.device.controller).ai;
  const trendSeries = useMemo(() => buildTrendSeries(aiChannels, aiCount), [aiChannels, aiCount]);
  // Break the live line if consecutive live samples are further apart than the live window.
  const livePoints = useMemo(
    () => buildEngineeringSeries(liveRaw, aiChannels, aiCount, thresholds.liveMaxAgeMs),
    [liveRaw, aiChannels, aiCount, thresholds.liveMaxAgeMs]
  );
  const historyPoints = useMemo(() => buildEngineeringSeries(history?.samples ?? [], aiChannels, aiCount), [history?.samples, aiChannels, aiCount]);

  if (deleted) {
    return (
      <div role="status" className="flex flex-col items-center justify-center text-center py-20 rounded-2xl border border-dashed border-border/50">
        <Trash2 className="w-10 h-10 text-muted-foreground/50 mb-3" aria-hidden="true" />
        <h1 className="text-base font-semibold mb-1">Controller deleted</h1>
        <p className="text-sm text-muted-foreground">Returning to 4G Controllers…</p>
      </div>
    );
  }
  if (notFound) return <NotFound />;

  if (!entry) {
    if (isCurrent && detail.error) {
      const err = detail.error;
      return (
        <div role="alert" className="flex flex-col items-center justify-center text-center py-16 px-6 rounded-2xl border border-red-500/25 bg-red-500/5">
          <AlertTriangle className="w-10 h-10 text-red-700 dark:text-red-400 mb-3" aria-hidden="true" />
          <h1 className="text-base font-semibold mb-1">Could not load controller</h1>
          <p className="text-sm text-muted-foreground max-w-md mb-5">{err.message}</p>
          <div className="flex gap-3">
            <button type="button" onClick={loadDetail} disabled={detail.loading} className="px-4 py-2 text-sm font-medium rounded-xl bg-gradient-to-r from-brand-500 to-cyan-500 text-white disabled:opacity-50">
              {detail.loading ? 'Retrying…' : 'Retry'}
            </button>
            {err.status === 401 && (
              <Link href={`/login?redirect=${encodeURIComponent(`/scada/controllers/${id}`)}`} className="px-4 py-2 text-sm font-medium rounded-xl border border-border/50">
                Sign in
              </Link>
            )}
          </div>
        </div>
      );
    }
    return <ControllerDetailSkeleton />;
  }

  // ── Derived, read-only view data ─────────────────────────────────────────
  const live = entry.live;
  const ageMs = currentAgeMs(entry.ageAnchor, nowMono);
  const link = linkStateFromAge(ageMs, thresholds);
  const muted = link === 'stale' || link === 'offline';
  const state = live.state;
  const uptime = formatUptime(state?.uptimeS);
  const restartAge = currentAgeMs(entry.restartAnchor ?? null, nowMono);
  const showRestart = restartAge !== null && restartAge <= RESTART_BANNER_WINDOW_MS && !!live.lastRebootDetectedAt;
  const lastAbs = live.lastTelemetryAt ? new Date(live.lastTelemetryAt).toLocaleString() : null;
  const channels = entry.device.controller.channels;
  const io = effectiveIoCounts(entry.device.controller);
  const sections = ioSections(io);
  const commandItems = commands?.items ?? [];
  // Current value of an alarm's channel, for "measured vs limit" next to the value at raise time.
  const alarmCurrentValue = (a: ControllerAlarm): string | null => {
    if (!state || muted || !a.channel) return null;
    const m = /^(AI|DI)(\d+)$/.exec(a.channel);
    if (!m) return null;
    const i = Number(m[2]) - 1;
    if (m[1] === 'AI') {
      const r = analogReading(state.aiV?.[i], channels?.ai[i]);
      return r.text ? `${r.text}${r.unit ? ` ${r.unit}` : ''}` : null;
    }
    const v = state.di?.[i];
    if (typeof v !== 'boolean') return null;
    const d = channels?.di[i];
    return v ? (d?.onText || 'HIGH') : (d?.offText || 'LOW');
  };
  const blockedReason = outputControlBlock({
    canControl, commandsEnabled: live.commandsEnabled, brokerConnected: live.brokerConnected, link, hasState: !!state,
  });
  // Phase 2C interlocks: preview which rules would block each DO right now (the server decides).
  // Same fail-safe as the backend: without LIVE telemetry, sensor rules show as blocking.
  const interlockRules = entry.device.controller.interlocks ?? [];
  const interlockCtx = {
    state: link === 'live' && state ? state : null,
    channels: channels ?? null,
    hasActiveCriticalAlarm: alarmState.loaded ? deviceAlarms.some((a) => a.active && a.severity === 'CRITICAL') : null,
  };
  const interlockViews = Array.from({ length: io.do }, (_, i) => ({
    configured: interlockRules.filter((r) => r.enabled && r.target === `DO${i + 1}`).length,
    on: evaluateInterlocks(interlockRules, `DO${i + 1}`, true, interlockCtx),
    off: evaluateInterlocks(interlockRules, `DO${i + 1}`, false, interlockCtx),
  }));
  const guardCount = (index: number, turnOn: boolean) =>
    interlockRules.filter((r) => r.enabled && r.target === `DO${index + 1}` && (r.action === 'BOTH' || r.action === (turnOn ? 'ON' : 'OFF'))).length;

  const outputControl = canControl ? {
    blockedReason,
    pending: Array.from({ length: io.do }, (_, i) => {
      const open = openCommandFor(commandItems, `DO${i + 1}`);
      return open ? COMMAND_STATUS_LABELS[open.status]?.label ?? open.status : null;
    }),
    onRequest: (index: number, turnOn: boolean) => setCommandTarget({
      deviceId: id, controllerName: entry.device.name, index, turnOn,
      tag: channels?.do[index]?.tag ?? null, feedbackDi: channels?.do[index]?.feedbackDi,
      guardedBy: guardCount(index, turnOn),
    }),
  } : undefined;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <BackLink />
        <div className="flex items-center gap-3">
          <span className="text-xs text-muted-foreground" title={socket.connected ? 'Receiving live updates' : `Live updates unavailable — refreshing every ${FALLBACK_REFRESH_MS / 1000} s`}>
            {socket.connected ? 'Live updates on' : 'Reconnecting…'}
          </span>
          {canControl && sections.channelConfig && (
            <button
              type="button"
              onClick={() => setChannelsOpen(true)}
              className="flex items-center gap-2 px-3 py-1.5 text-sm font-medium rounded-xl border border-border/50 bg-card/80 hover:border-brand-500/40 transition-colors"
            >
              <SlidersHorizontal className="w-4 h-4" aria-hidden="true" /> Channels
            </button>
          )}
          {canEditInterlocks && sections.do && (
            <button
              type="button"
              onClick={() => setInterlocksOpen(true)}
              className="flex items-center gap-2 px-3 py-1.5 text-sm font-medium rounded-xl border border-border/50 bg-card/80 hover:border-brand-500/40 transition-colors"
            >
              <ShieldAlert className="w-4 h-4" aria-hidden="true" /> Interlocks{interlockRules.length ? ` (${interlockRules.filter((r) => r.enabled).length})` : ''}
            </button>
          )}
          {canDelete && (
            <button
              type="button"
              onClick={() => { setDeleteError(null); setDeleteOpen(true); }}
              className="flex items-center gap-2 px-3 py-1.5 text-sm font-medium rounded-xl border border-red-500/30 text-red-700 dark:text-red-400 bg-card/80 hover:bg-red-500/10 transition-colors"
            >
              <Trash2 className="w-4 h-4" aria-hidden="true" /> Delete
            </button>
          )}
          <button
            type="button"
            onClick={() => { loadDetail(); loadHistory(); loadAlarms(); }}
            disabled={detail.loading}
            className="flex items-center gap-2 px-3 py-1.5 text-sm font-medium rounded-xl border border-border/50 bg-card/80 hover:border-brand-500/40 transition-colors disabled:opacity-50"
          >
            <RefreshCw className={`w-4 h-4 ${detail.loading ? 'animate-spin' : ''}`} aria-hidden="true" /> Refresh
          </button>
        </div>
      </div>

      {/* Server switches (audit P1-7): why the link reads offline / outputs are refused. */}
      <ControllerConfigBanner />

      <ControllerDetailHeader
        name={entry.device.name}
        controllerId={entry.device.controller.controllerId || live.controllerId}
        assetId={entry.device.controller.assetId ?? null}
        model={entry.device.controller.model}
        link={link}
        ageMs={ageMs}
        lastTelemetryAt={live.lastTelemetryAt}
        uptime={uptime}
        firmware={live.firmwareVersion}
        signal={formatSignal(entry.signal)}
        imei={entry.device.gsm?.imei ?? null}
        operator={entry.signal?.operator ?? null}
        supply={formatSupply(entry.signal?.supplyMv)}
        canControl={canControl}
      />

      {/* ── Banners ─────────────────────────────────────────────────────── */}
      {isCurrent && detail.error && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 rounded-xl border border-amber-500/25 bg-amber-500/5 text-sm">
          <span className="flex items-center gap-2 text-amber-700 dark:text-amber-400">
            <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" /> {detail.error.message} Showing the last loaded data.
          </span>
          <button type="button" onClick={loadDetail} disabled={detail.loading} className="text-xs font-semibold underline underline-offset-2 disabled:opacity-50">Retry</button>
        </div>
      )}
      {link === 'provisioning' && (
        <div role="status" className="flex items-center gap-2 px-4 py-3 rounded-xl border border-sky-500/25 bg-sky-500/5 text-sm text-sky-700 dark:text-sky-400">
          <Clock className="w-4 h-4 shrink-0" aria-hidden="true" />
          Awaiting first telemetry — this controller has not reported yet. Values will appear when it does.
        </div>
      )}
      {muted && (
        <div role="status" className={`flex items-center gap-2 px-4 py-3 rounded-xl border text-sm ${link === 'stale' ? 'border-amber-500/25 bg-amber-500/5 text-amber-700 dark:text-amber-400' : 'border-slate-500/30 bg-slate-500/5 text-slate-700 dark:text-slate-300'}`}>
          <Clock className="w-4 h-4 shrink-0" aria-hidden="true" />
          {link === 'stale' ? 'Telemetry is late.' : 'Controller is offline.'} Showing last-known values from {lastAbs ?? 'unknown time'} ({formatAge(ageMs)}).
        </div>
      )}
      {showRestart && (
        <div role="status" className="flex items-center gap-2 px-4 py-3 rounded-xl border border-violet-500/25 bg-violet-500/5 text-sm text-violet-700 dark:text-violet-300">
          <RotateCcw className="w-4 h-4 shrink-0" aria-hidden="true" />
          Controller restart detected at {new Date(live.lastRebootDetectedAt as string).toLocaleString()}. Displayed I/O values reflect the latest telemetry received after restart.
        </div>
      )}

      {/* ── Alarms (Phase 2A) ───────────────────────────────────────────── */}
      <ControllerAlarmsPanel
        alarms={deviceAlarms}
        loading={alarmState.loading}
        error={alarmState.error?.message ?? null}
        canAcknowledge={canAckAlarms}
        onRetry={loadAlarms}
        currentValue={alarmCurrentValue}
      />

      {/* ── I/O: only the channel types this controller has (0-to-N per type) ── */}
      <p className="text-[11px] text-muted-foreground" data-testid="controller-io-summary">I/O: <span className="font-mono">{ioSummary(io)}</span></p>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {sections.di && <DigitalIoPanel kind="di" values={state?.di ?? null} muted={muted} count={io.di} diChannels={channels?.di} />}
        {sections.do && (
          <DigitalIoPanel
            kind="do" values={state?.do ?? null} muted={muted} count={io.do}
            doChannels={channels?.do} diValues={sections.doFeedback ? state?.di ?? null : null} control={outputControl}
            interlocks={interlockViews}
          />
        )}
        {sections.ai && (
          <AnalogPanel kind="ai" values={state?.aiV ?? null} muted={muted} count={io.ai} aoMinV={thresholds.aoMinV} aoMaxV={thresholds.aoMaxV} aiChannels={channels?.ai} />
        )}
        {sections.ao && <AnalogPanel kind="ao" values={state?.aoV ?? null} muted={muted} count={io.ao} aoMinV={thresholds.aoMinV} aoMaxV={thresholds.aoMaxV} />}
      </div>

      {/* ── Trends (AI only) ────────────────────────────────────────────── */}
      {sections.aiTrends && (
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        <div className="xl:col-span-2 min-w-0">
          <AiHistoryChart
            points={historyPoints}
            series={trendSeries}
            rangeKey={rangeKey}
            rangeStart={history?.rangeStart ?? 0}
            rangeEnd={history?.rangeEnd ?? 0}
            loading={!!history?.loading}
            error={history?.error?.message ?? null}
            onRangeChange={setRangeKey}
            onRetry={loadHistory}
          />
        </div>
        <div className="min-w-0">
          <AiLiveTrend points={livePoints} series={trendSeries} />
        </div>
      </div>
      )}

      {sections.dioHistory && (
        <DioHistoryStrip
          samples={history?.samples ?? []}
          rangeStart={history?.rangeStart ?? 0}
          rangeEnd={history?.rangeEnd ?? 0}
          loading={!!history?.loading}
          error={history?.error?.message ?? null}
          diCount={io.di}
          doCount={io.do}
        />
      )}

      {/* ── Diagnostics & identity ──────────────────────────────────────── */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <DiagnosticsPanel
          link={link}
          socketConnected={socket.connected}
          brokerConnected={live.brokerConnected}
          ageMs={ageMs}
          lastTelemetryAt={live.lastTelemetryAt}
          uptime={uptime}
          rejectedTelemetryCount={live.rejectedTelemetryCount}
          lastRebootDetectedAt={live.lastRebootDetectedAt}
          thresholds={thresholds}
          presence={live.presence}
        />
        <DeviceInfoPanel
          controllerId={entry.device.controller.controllerId || live.controllerId}
          assetId={entry.device.controller.assetId ?? null}
          name={entry.device.name}
          model={entry.device.controller.model}
          registeredAt={entry.device.controller.registration?.registeredAt ?? entry.device.createdAt}
        />
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        <div className="xl:col-span-2 min-w-0">
          <CommandHistoryPanel
            items={commands?.items ?? []}
            loading={!!commands?.loading}
            error={commands?.error?.message ?? null}
            protocolVersion={live.protocolVersion}
          />
        </div>
        {canExport && (
          <ControllerExportPanel deviceId={id} historyMs={HISTORY_RANGES[rangeKey].ms} historyLabel={`last ${HISTORY_RANGES[rangeKey].label}`} />
        )}
      </div>

      {channelsOpen && canControl && (
        <ChannelConfigDialog
          deviceId={id}
          controllerName={entry.device.name}
          channels={channels}
          counts={{ di: io.di, do: io.do, ai: io.ai }}
          canConfigureAlarms={canEditAlarms}
          onSaved={loadDetail}
          onClose={() => setChannelsOpen(false)}
        />
      )}
      {interlocksOpen && canEditInterlocks && (
        <InterlockConfigDialog
          deviceId={id}
          controllerName={entry.device.name}
          rules={interlockRules}
          channels={channels}
          io={{ di: io.di, do: io.do, ai: io.ai }}
          onSaved={loadDetail}
          onClose={() => setInterlocksOpen(false)}
        />
      )}
      {deleteOpen && canDelete && (
        <DeleteControllerDialog
          name={entry.device.name}
          assetId={entry.device.controller.assetId ?? null}
          controllerId={entry.device.controller.controllerId || null}
          busy={deleteBusy}
          error={deleteError}
          onCancel={cancelDelete}
          onConfirm={confirmDelete}
        />
      )}
      {commandTarget && canControl && (
        <OutputCommandDialog
          target={commandTarget}
          onSent={(command) => dispatch(controllerCommandUpdated({ deviceId: id, command }))}
          onClose={() => setCommandTarget(null)}
        />
      )}
    </div>
  );
}

function DetailRoute() {
  const params = useParams<{ id: string }>();
  const id = typeof params?.id === 'string' ? params.id : '';
  if (!OBJECT_ID.test(id)) return <NotFound />; // never call the API with a malformed id
  return <ControllerDetail key={id} id={id} />;
}

export default function ControllerDetailPage() {
  return (
    <MainLayout>
      <div className="container mx-auto px-4 py-6 md:py-8 max-w-7xl">
        <RoleGuard permission="scada" subpage="controllers" showDenied>
          <DetailRoute />
        </RoleGuard>
      </div>
    </MainLayout>
  );
}
