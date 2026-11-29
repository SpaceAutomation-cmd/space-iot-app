'use client';

/**
 * 4G controller detail — READ-ONLY monitoring dashboard (Stage D2).
 *
 * Data: GET /api/controllers/:id and GET /api/controllers/:id/telemetry (owner-scoped by the
 * backend; 404 for not found / not owned) + the D1 authenticated socket hook for live room
 * updates. No commands, setpoints, provisioning, credentials or MQTT access exist here.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useDispatch, useSelector } from 'react-redux';
import { AlertTriangle, ArrowLeft, Clock, RefreshCw, RotateCcw, SearchX } from 'lucide-react';
import { MainLayout } from '@/components/MainLayout';
import { RoleGuard } from '@/components/RoleGuard';
import { AppDispatch, RootState } from '@/store/store';
import { fetchControllerCommands, fetchControllerDetail, fetchControllerHistory } from '@/store/slices/controllerSlice';
import { useControllerListSocket } from '@/hooks/useControllerListSocket';
import { useMonotonicNow } from '@/hooks/useMonotonicNow';
import {
  AiPoint, appendLivePoint, buildAiSeries, currentAgeMs, formatAge, formatSignal, formatUptime,
  HistoryRangeKey, linkStateFromAge, RESTART_BANNER_WINDOW_MS,
} from '@/lib/controllerStatus';
import { ControllerDetailHeader } from '@/components/controllers/detail/ControllerDetailHeader';
import { DigitalIoPanel } from '@/components/controllers/detail/DigitalIoPanel';
import { AnalogPanel } from '@/components/controllers/detail/AnalogPanel';
import { AiHistoryChart, AiLiveTrend } from '@/components/controllers/detail/AiTrendCharts';
import { DioHistoryStrip } from '@/components/controllers/detail/DioHistoryStrip';
import { ControllerDetailSkeleton, DeviceInfoPanel, DiagnosticsPanel } from '@/components/controllers/detail/InfoPanels';
import { CommandHistoryPanel } from '@/components/controllers/detail/CommandHistoryPanel';

const OBJECT_ID = /^[0-9a-fA-F]{24}$/;
const FALLBACK_REFRESH_MS = 30_000;
const LIVE_BUFFER_MAX = 300; // ≈10 min at the firmware's 2 s telemetry interval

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
  const [rangeKey, setRangeKey] = useState<HistoryRangeKey>('1h');
  const nowMono = useMonotonicNow(1000);

  const isCurrent = detail.id === id;
  const notFound = isCurrent && detail.error?.status === 404;

  // Read-only loads. Never sends anything to the controller.
  const loadDetail = useCallback(() => { dispatch(fetchControllerDetail(id)); }, [dispatch, id]);
  const loadHistory = useCallback(() => { dispatch(fetchControllerHistory({ id, rangeKey })); }, [dispatch, id, rangeKey]);
  useEffect(() => { loadDetail(); }, [loadDetail]);

  const confirmed = isCurrent && detail.loaded && !!entry; // backend confirmed access (owner)
  useEffect(() => { if (confirmed) loadHistory(); }, [confirmed, loadHistory]);
  // Read-only command audit, loaded once; afterwards kept current by controllerCommandUpdate events.
  useEffect(() => { if (confirmed) dispatch(fetchControllerCommands(id)); }, [confirmed, dispatch, id]);

  // Live room updates via the existing D1 hook — joined only after the backend returned the
  // controller (ownership is still re-checked server-side on join).
  const roomIds = useMemo(() => (confirmed ? [id] : []), [confirmed, id]);
  const socket = useControllerListSocket(roomIds);

  // Safe refresh fallback while live updates are unavailable.
  useEffect(() => {
    if (!confirmed || socket.connected) return;
    const t = setInterval(() => { if (!document.hidden) loadDetail(); }, FALLBACK_REFRESH_MS);
    return () => clearInterval(t);
  }, [confirmed, socket.connected, loadDetail]);

  // Live trend buffer: ONLY values received over the socket while this page is open.
  const [liveRaw, setLiveRaw] = useState<AiPoint[]>([]);
  const lastLiveRef = useRef<string | null>(null);
  useEffect(() => { setLiveRaw([]); lastLiveRef.current = null; }, [id]);
  const liveTelemetryAt = entry?.ageAnchor?.ageMs === 0 ? entry.live.lastTelemetryAt : null;
  useEffect(() => {
    if (!entry || !liveTelemetryAt || liveTelemetryAt === lastLiveRef.current) return;
    lastLiveRef.current = liveTelemetryAt;
    const t = Date.parse(liveTelemetryAt);
    const ai = entry.live.state?.aiV ?? [];
    if (!Number.isFinite(t)) return;
    const val = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    setLiveRaw((buf) => appendLivePoint(buf, { t, ai1: val(ai[0]), ai2: val(ai[1]) }, LIVE_BUFFER_MAX));
  }, [entry, liveTelemetryAt]);
  // Break the live line if consecutive live samples are further apart than the live window.
  const livePoints = useMemo(
    () => buildAiSeries(liveRaw.map((p) => ({ t: p.t, di: [], do: [], aiV: [p.ai1 ?? Number.NaN, p.ai2 ?? Number.NaN], aoV: [] })), thresholds.liveMaxAgeMs),
    [liveRaw, thresholds.liveMaxAgeMs]
  );

  const historyPoints = useMemo(() => buildAiSeries(history?.samples ?? []), [history?.samples]);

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

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <BackLink />
        <div className="flex items-center gap-3">
          <span className="text-xs text-muted-foreground" title={socket.connected ? 'Receiving live updates' : `Live updates unavailable — refreshing every ${FALLBACK_REFRESH_MS / 1000} s`}>
            {socket.connected ? 'Live updates on' : 'Reconnecting…'}
          </span>
          <button
            type="button"
            onClick={() => { loadDetail(); loadHistory(); }}
            disabled={detail.loading}
            className="flex items-center gap-2 px-3 py-1.5 text-sm font-medium rounded-xl border border-border/50 bg-card/80 hover:border-brand-500/40 transition-colors disabled:opacity-50"
          >
            <RefreshCw className={`w-4 h-4 ${detail.loading ? 'animate-spin' : ''}`} aria-hidden="true" /> Refresh
          </button>
        </div>
      </div>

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

      {/* ── I/O (read-only) ─────────────────────────────────────────────── */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <DigitalIoPanel kind="di" values={state?.di ?? null} muted={muted} />
        <DigitalIoPanel kind="do" values={state?.do ?? null} muted={muted} />
        <AnalogPanel kind="ai" values={state?.aiV ?? null} muted={muted} aoMinV={thresholds.aoMinV} aoMaxV={thresholds.aoMaxV} />
        <AnalogPanel kind="ao" values={state?.aoV ?? null} muted={muted} aoMinV={thresholds.aoMinV} aoMaxV={thresholds.aoMaxV} />
      </div>

      {/* ── Trends ──────────────────────────────────────────────────────── */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        <div className="xl:col-span-2 min-w-0">
          <AiHistoryChart
            points={historyPoints}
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
          <AiLiveTrend points={livePoints} />
        </div>
      </div>

      <DioHistoryStrip
        samples={history?.samples ?? []}
        rangeStart={history?.rangeStart ?? 0}
        rangeEnd={history?.rangeEnd ?? 0}
        loading={!!history?.loading}
        error={history?.error?.message ?? null}
      />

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

      <CommandHistoryPanel
        items={commands?.items ?? []}
        loading={!!commands?.loading}
        error={commands?.error?.message ?? null}
        protocolVersion={live.protocolVersion}
      />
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
        <RoleGuard permission="scada" showDenied>
          <DetailRoute />
        </RoleGuard>
      </div>
    </MainLayout>
  );
}
