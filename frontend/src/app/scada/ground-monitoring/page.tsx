'use client';

/**
 * SCADA › Ground Monitoring — the GLT500T groundwater SCADA dashboard, a self-contained static page in
 * public/ground-monitoring/index.html, embedded in the authenticated SCADA shell.
 *
 * /ground-monitoring/* is the only path allowed to be framed (X-Frame-Options SAMEORIGIN +
 * frame-ancestors 'self'; every other path stays DENY), see next.config.js and vercel.json.
 *
 * GM-02: the dashboard runs in a sandbox WITHOUT allow-same-origin, both here (iframe sandbox) and when
 * opened directly (CSP `sandbox` response header, with connect-src 'none'). It gets an opaque origin and
 * no network access: nothing it loads can read this app's session tokens or reach any server.
 *
 * GM-01: live data comes from the private HiveMQ Cloud broker through the SpaceIoT backend
 * (services/groundMonitoringMqttService.ts). This wrapper owns the authenticated Socket.IO connection and
 * the API calls (apiFetch) and serves the dashboard over a schema-checked postMessage channel
 * (lib/groundCalibrationBridge.ts): live telemetry / LWT status / calibration ACKs of the watched site,
 * GET /api/ground-monitoring/status, POST /api/ground-monitoring/command (AIR_CAL / WIRE / CASING /
 * CORRECTION) and the GLT500T site calibration API. Tokens and broker credentials never enter the iframe.
 *
 * Reload: the bridge keeps the selected site and the last known reading / status / calibration in this
 * app's storage (lib/groundRestoreStore.ts, per signed-in user) and hands them to the dashboard in its
 * first hello, so a refresh repaints the last state at once and live data then takes over.
 *
 * "Manage Sites" (engineer / admin / super_admin) opens the site registry dialog
 * (components/ground-monitoring). After a change the dashboard is reloaded (same sandbox) so it
 * re-reads its site list.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Socket } from 'socket.io-client';
import { useSelector } from 'react-redux';
import { Droplets, Loader2, Maximize2 } from 'lucide-react';
import { MainLayout } from '@/components/MainLayout';
import { RoleGuard } from '@/components/RoleGuard';
import { useRole } from '@/hooks/useRole';
import { apiFetch } from '@/lib/apiFetch';
import { API_ENDPOINTS } from '@/lib/config';
import { createAuthenticatedSocket } from '@/lib/socket';
import type { RootState } from '@/store/store';
import {
  canCalibrateGroundSite, createGroundMonitoringBridge, joinWithTimeout, JoinResult,
} from '@/lib/groundCalibrationBridge';
import { browserGroundRestoreStore } from '@/lib/groundRestoreStore';
import { ManageGroundSitesButton } from '@/components/ground-monitoring/ManageGroundSitesButton';

const GROUND_MONITORING_SRC = '/ground-monitoring/index.html';
/** No allow-same-origin (GM-02): the framed page must never share this origin's storage. */
const GROUND_MONITORING_SANDBOX = 'allow-scripts allow-forms allow-modals allow-downloads';

function GroundMonitoringView() {
  const [loaded, setLoaded] = useState(false);
  /** Bumped after a site registry change: remounts the dashboard so it re-reads its site list. */
  const [frameKey, setFrameKey] = useState(0);
  /** iPhone Safari has no element fullscreen: the button is only shown where it works. */
  const [canFullscreen, setCanFullscreen] = useState(false);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const socketRef = useRef<Socket | null>(null);
  const access = useRole();
  /** Ground Monitoring Calibration permission (lib/groundCalibrationBridge.ts), read by the bridge on every hello. */
  const calibrateRef = useRef(false);
  calibrateRef.current = canCalibrateGroundSite(access);
  /** The signed-in user the restore state belongs to (read lazily by the store). */
  const userId = useSelector((state: RootState) => state.auth.user?._id ?? null);
  const userIdRef = useRef<string | null>(userId);
  userIdRef.current = userId;

  const bridge = useMemo(() => createGroundMonitoringBridge({
    getFrameWindow: () => frameRef.current?.contentWindow ?? null,
    apiFetch: (input, init) => apiFetch(input, init),
    endpoints: {
      calibration: API_ENDPOINTS.GROUND_CALIBRATION,
      restore: API_ENDPOINTS.GROUND_CALIBRATION_RESTORE,
      airCalibration: API_ENDPOINTS.GROUND_CALIBRATION_AIR,
      status: API_ENDPOINTS.GROUND_STATUS,
      command: API_ENDPOINTS.GROUND_COMMAND,
    },
    // UI hints for the dashboard (the Ground Monitoring Calibration permission, admins always); the API
    // decides per site (owned or shared through Site Access) and its `canEdit` answer wins.
    canEdit: () => calibrateRef.current,
    canCommand: () => calibrateRef.current,
    live: {
      join: (topic) => {
        const socket = socketRef.current;
        if (!socket || !socket.connected) return Promise.resolve<JoinResult>({ ok: false, error: 'not_connected' });
        return joinWithTimeout((t, ack) => { socket.emit('joinGroundSite', t, ack); }, topic);
      },
      leave: () => { socketRef.current?.emit('leaveGroundSite'); },
    },
    store: browserGroundRestoreStore(() => userIdRef.current),
  }), []);

  useEffect(() => {
    setCanFullscreen(document.fullscreenEnabled === true && typeof boxRef.current?.requestFullscreen === 'function');
  }, []);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => bridge.onMessage(event);
    // A refresh unloads the page before the bridge's delayed save: write the last view now.
    const onPageHide = () => bridge.flush();
    window.addEventListener('message', onMessage);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('message', onMessage);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [bridge]);

  useEffect(() => {
    const socket = createAuthenticatedSocket();
    socketRef.current = socket;
    // Named handlers: each one is removed with the same reference on unmount (no listener leaks).
    const onConnect = () => bridge.onLinkChange(true);
    const onDisconnect = () => bridge.onLinkChange(false);
    const onTelemetry = (data: unknown) => bridge.pushLive('telemetry', data);
    const onStatus = (data: unknown) => bridge.pushLive('status', data);
    const onAck = (data: unknown) => bridge.pushLive('ack', data);
    const onBroker = (data: unknown) => bridge.pushLive('broker', data);
    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('groundTelemetry', onTelemetry);
    socket.on('groundStatus', onStatus);
    socket.on('groundAck', onAck);
    socket.on('groundBroker', onBroker);
    return () => {
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('groundTelemetry', onTelemetry);
      socket.off('groundStatus', onStatus);
      socket.off('groundAck', onAck);
      socket.off('groundBroker', onBroker);
      bridge.dispose();
      socketRef.current = null;
      socket.disconnect();
    };
  }, [bridge]);

  const reloadDashboard = () => {
    socketRef.current?.emit('leaveGroundSite');
    setLoaded(false);
    setFrameKey((k) => k + 1);
  };

  const fullscreen = () => {
    const box = boxRef.current;
    if (box && document.fullscreenElement !== box) void box.requestFullscreen?.().catch(() => undefined);
  };

  return (
    <div className="flex flex-col h-full min-h-[36rem] gap-3 px-2 py-3 sm:px-4 sm:py-4 md:py-5">
      <header className="flex flex-wrap items-center justify-between gap-3 px-1 sm:px-0">
        <div className="min-w-0">
          <h1 className="flex items-center gap-2 text-xl sm:text-2xl font-bold text-foreground">
            <Droplets className="w-5 h-5 text-brand-600 dark:text-brand-400" aria-hidden="true" /> Ground Monitoring
          </h1>
          <p className="text-xs sm:text-sm text-muted-foreground mt-0.5">GLT500T groundwater SCADA — water level, temperature, site calibration and events.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ManageGroundSitesButton onSitesChanged={reloadDashboard} />
          {canFullscreen && (
            <button
              type="button"
              onClick={fullscreen}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-xl border border-border/50 bg-card/80 hover:border-brand-500/40 transition-colors"
            >
              <Maximize2 className="w-4 h-4" aria-hidden="true" /> Fullscreen
            </button>
          )}
        </div>
      </header>
      <div ref={boxRef} className="relative flex-1 min-h-0 rounded-xl sm:rounded-2xl border border-border/50 bg-white overflow-hidden shadow-sm">
        {!loaded && (
          <div className="absolute inset-0 flex items-center justify-center gap-2 text-sm text-slate-500" role="status">
            <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> Loading Ground Monitoring…
          </div>
        )}
        <iframe
          src={GROUND_MONITORING_SRC}
          title="Ground Monitoring"
          key={frameKey}
          ref={frameRef}
          onLoad={() => { setLoaded(true); bridge.hello(); }}
          sandbox={GROUND_MONITORING_SANDBOX}
          referrerPolicy="no-referrer"
          className="absolute inset-0 w-full h-full border-0"
        />
      </div>
    </div>
  );
}

export default function GroundMonitoringPage() {
  return (
    <MainLayout>
      <RoleGuard permission="scada" subpage="ground_monitoring" showDenied>
        <GroundMonitoringView />
      </RoleGuard>
    </MainLayout>
  );
}
