'use client';

import { useEffect, useState, useRef, useCallback } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { serverReason } from '@/lib/serverReason';
import { AllRelaysOnDialog } from '@/components/controls/ConfirmDialog';
import { API_ENDPOINTS } from '@/lib/config';
import { apiFetch } from '@/lib/apiFetch';
import { createAuthenticatedSocket } from '@/lib/socket';
import { useCanControlEquipment } from '@/hooks/useCanControlEquipment';
import { CONTROL_DENIED_HINT } from '@/lib/equipmentControl';
import { ResponsiveContainer, AreaChart, Area, XAxis, YAxis, Tooltip, ReferenceLine } from 'recharts';
import type { Socket } from 'socket.io-client';
import { ArrowLeft, Download, RefreshCw, Wifi, WifiOff, Activity, RotateCcw, Settings, ChevronDown, ChevronUp, Save, AlertCircle, X } from 'lucide-react';

// ─── Types ───────────────────────────────────────────────────────────────────

interface DeviceInfo {
  _id: string;
  name: string;
  status: 'online' | 'offline';
  macAddress?: string;
  ipAddress?: string;
  firmwareVersion?: string;
  relayCount?: number;
  inputCount?: number;
  relayLabels?: string[];
  inputLabels?: string[];
  lastSeen?: string;
}

interface DataPoint {
  timestamp: string;
  pressure: number;
  relays: boolean[];
  inputs: boolean[];
  setpoint: number;
  rssi: number;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** JSON request headers. apiFetch adds the Authorization header (current token, shared refresh on 401). */
const JSON_HEADERS = { 'Content-Type': 'application/json' };

function rssiInfo(rssi: number) {
  if (rssi >= -60) return { text: 'Excellent', color: '#22c55e' };
  if (rssi >= -70) return { text: 'Good',      color: '#22c55e' };
  if (rssi >= -80) return { text: 'Fair',      color: '#f59e0b' };
  return                  { text: 'Weak',      color: '#ef4444' };
}

function timeAgo(dateStr?: string) {
  if (!dateStr) return '—';
  const diff = Math.floor((Date.now() - new Date(dateStr).getTime()) / 1000);
  if (diff < 5)    return 'just now';
  if (diff < 60)   return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  return `${Math.floor(diff / 3600)}h ${Math.floor((diff % 3600) / 60)}m ago`;
}

// ─── Skeleton ─────────────────────────────────────────────────────────────────

function Skeleton({ className = '' }: { className?: string }) {
  return <div className={`animate-pulse bg-white/06 rounded-lg ${className}`} />;
}

function LoadingSkeleton() {
  return (
    <div className="p-4 md:p-6 space-y-4 max-w-7xl mx-auto">
      <div className="flex justify-between items-start">
        <div className="space-y-2"><Skeleton className="h-6 w-48" /><Skeleton className="h-3 w-72" /></div>
        <Skeleton className="h-7 w-20 rounded-full" />
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-[1fr_280px] gap-4">
        <Skeleton className="h-64" />
        <div className="space-y-4"><Skeleton className="h-28" /><Skeleton className="h-28" /></div>
      </div>
      <Skeleton className="h-40" />
    </div>
  );
}

// ─── Component ───────────────────────────────────────────────────────────────

export default function DeviceScadaPage() {
  const { id }  = useParams<{ id: string }>();
  const canControl = useCanControlEquipment();   // UI hint; the backend enforces control roles
  const router  = useRouter();

  const [device,       setDevice]       = useState<DeviceInfo | null>(null);
  const [history,      setHistory]      = useState<DataPoint[]>([]);
  const [relays,       setRelays]       = useState<boolean[]>(Array(8).fill(false));
  const [inputs,       setInputs]       = useState<boolean[]>(Array(7).fill(false));
  const [pressure,     setPressure]     = useState(0);
  const [setpoint,     setSetpoint]     = useState(0);
  const [rssi,         setRssi]         = useState(0);
  const [lastSeen,     setLastSeen]     = useState<string | undefined>();
  const [isOnline,     setIsOnline]     = useState(false);
  const [loading,      setLoading]      = useState(true);
  const [socketOk,     setSocketOk]     = useState(false);
  const [pendingRelay,  setPendingRelay]  = useState<number | null>(null);
  const [tick,          setTick]          = useState(0);
  const [wifiResetOpen, setWifiResetOpen] = useState(false);
  const [wifiResetting, setWifiResetting] = useState(false);

  // Settings panel
  const [settingsOpen,  setSettingsOpen]  = useState(false);
  const [editName,      setEditName]      = useState('');
  const [editRelayLabels, setEditRelayLabels] = useState<string[]>([]);
  const [editInputLabels, setEditInputLabels] = useState<string[]>([]);
  const [settingsSaving, setSettingsSaving] = useState(false);

  // Inline toast
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastRef.current) clearTimeout(toastRef.current);
    toastRef.current = setTimeout(() => setToastMsg(null), 4000);
  }, []);

  const socketRef   = useRef<Socket | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevRelays  = useRef<boolean[]>([]);               // for optimistic rollback


  // ── Live "last seen" clock ────────────────────────────────────────────────
  useEffect(() => {
    const t = setInterval(() => setTick(n => n + 1), 5000);
    return () => clearInterval(t);
  }, []);

  // ── Initial data load ─────────────────────────────────────────────────────
  const loadDevice = useCallback(async () => {
    if (!id) return;
    try {
      const [devRes, histRes] = await Promise.all([
        apiFetch(API_ENDPOINTS.DEVICE_DETAIL(id)),
        apiFetch(`${API_ENDPOINTS.DEVICE_HISTORY(id)}?limit=120`),
      ]);
      if (devRes.ok) {
        const dev: DeviceInfo = await devRes.json();
        setDevice(dev);
        setIsOnline(dev.status === 'online');
        setLastSeen(dev.lastSeen);
        setRelays(Array(dev.relayCount ?? 8).fill(false));
        setInputs(Array(dev.inputCount ?? 7).fill(false));
        setEditName(dev.name);
        setEditRelayLabels(dev.relayLabels ?? Array(dev.relayCount ?? 8).fill(''));
        setEditInputLabels(dev.inputLabels ?? Array(dev.inputCount ?? 7).fill(''));
      }
      if (histRes.ok) {
        const rows: DataPoint[] = await histRes.json();
        const sorted = [...rows].reverse();
        setHistory(sorted);
        if (sorted.length > 0) {
          const last = sorted[sorted.length - 1];
          setPressure(last.pressure);
          setSetpoint(last.setpoint);
          setRssi(last.rssi);
          if (last.relays?.length)  setRelays(last.relays);
          if (last.inputs?.length)  setInputs(last.inputs);
          setLastSeen(last.timestamp);
        }
      }
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => { loadDevice(); }, [loadDevice]);

  // ── Socket.io ─────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!id) return;
    // lib/socket keeps socket.auth in step with refreshed access tokens.
    const socket = createAuthenticatedSocket();
    socketRef.current = socket;

    // Live data arrives only in the ownership-checked device room; (re)join on every connect.
    socket.on('connect',    () => { setSocketOk(true); socket.emit('joinDevice', id); });
    socket.on('disconnect', () => setSocketOk(false));

    socket.on('deviceStatus', (payload: { deviceId: string; status: string }) => {
      if (String(payload.deviceId) !== id) return;
      setIsOnline(payload.status === 'online');
      if (payload.status === 'online') setLastSeen(new Date().toISOString());
    });

    socket.on('deviceData', (payload: Partial<DataPoint> & { deviceId?: string }) => {
      if (payload.deviceId && String(payload.deviceId) !== id) return;
      const pt: DataPoint = {
        timestamp: payload.timestamp ?? new Date().toISOString(),
        pressure:  payload.pressure  ?? 0,
        relays:    payload.relays    ?? [],
        inputs:    payload.inputs    ?? [],
        setpoint:  payload.setpoint  ?? 0,
        rssi:      payload.rssi      ?? 0,
      };
      setHistory(prev => [...prev.slice(-119), pt]);
      setPressure(pt.pressure);
      setRssi(pt.rssi);
      setLastSeen(pt.timestamp);
      if (pt.setpoint !== undefined) setSetpoint(pt.setpoint);
      if (pt.relays.length)  setRelays(pt.relays);
      if (pt.inputs.length)  setInputs(pt.inputs);
    });

    // Outcome of a control command for this device (from this or another session), sent when the
    // DEVICE acknowledges or the command expires: { deviceId, payload, timestamp, commandId, status }.
    // Only an ACKNOWLEDGED command changes the shown state; the next deviceData corrects the rest.
    socket.on('controlAck', (ack: { deviceId: string; payload?: Record<string, unknown>; status?: string; message?: string }) => {
      if (String(ack.deviceId) !== id || !ack.payload) return;
      if (ack.status && ack.status !== 'ACKNOWLEDGED') {
        showToast(ack.status === 'EXPIRED' ? 'The device did not confirm the command.' : `The device rejected the command${ack.message ? `: ${ack.message}` : '.'}`);
        return;
      }
      const { relay, state, setpoint: sp } = ack.payload;
      if (typeof state === 'boolean') {
        if (relay === 'all') setRelays(prev => prev.map(() => state));
        else if (typeof relay === 'number' && Number.isInteger(relay)) {
          setRelays(prev => (relay >= 0 && relay < prev.length ? prev.map((r, i) => (i === relay ? state : r)) : prev));
        }
      }
      if (typeof sp === 'number' && Number.isFinite(sp)) setSetpoint(sp);
    });

    return () => {
      socket.emit('leaveDevice', id);
      socket.disconnect();
    };
  }, [id, showToast]);

  // ── Control ───────────────────────────────────────────────────────────────
  const refusal = useRef<string | null>(null);   // the server's reason of the last refused command
  const sendControl = useCallback(async (payload: Record<string, unknown>) => {
    if (!id) return;
    if (!canControl) return false;   // controls are disabled for this role; never send
    const res = await apiFetch(API_ENDPOINTS.DEVICE_CONTROL(id), {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(payload),
    }).catch(() => null);
    refusal.current = res && !res.ok ? await serverReason(res, 'Command not sent') : null;
    return res?.ok ?? false;
  }, [id, canControl]);

  const toggleRelay = async (i: number) => {
    if (pendingRelay !== null) return;
    const snapshot = [...relays];
    prevRelays.current = snapshot;
    const next = [...relays];
    next[i] = !next[i];
    setRelays(next);
    setPendingRelay(i);
    const ok = await sendControl({ relay: i, state: next[i] });
    if (!ok) { setRelays(prevRelays.current); showToast(refusal.current ?? 'Failed to toggle relay. Check device connection.'); }
    setPendingRelay(null);
  };

  const toggleAllRelays = async (state: boolean) => {
    const snapshot = [...relays];
    prevRelays.current = snapshot;
    setRelays(Array(relays.length).fill(state));
    const ok = await sendControl({ relay: 'all', state });
    if (!ok) { setRelays(prevRelays.current); showToast(refusal.current ?? 'Failed to send command. Check device connection.'); }
  };
  const [allOnOpen, setAllOnOpen] = useState(false);
  const closeAllOn = useCallback(() => setAllOnOpen(false), []);

  const handleSetpointChange = (val: number) => {
    setSetpoint(val);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(async () => {
      const ok = await sendControl({ setpoint: val });
      if (!ok) showToast('Failed to update setpoint. Check device connection.');
    }, 300);
  };

  const handleWifiReset = async () => {
    setWifiResetting(true);
    const ok = await sendControl({ cmd: 'reset_wifi' });
    if (!ok) showToast('Failed to send WiFi reset command.');
    setTimeout(() => { setWifiResetting(false); setWifiResetOpen(false); }, 2000);
  };

  const handleSaveSettings = async () => {
    if (!id) return;
    setSettingsSaving(true);
    try {
      const res = await apiFetch(API_ENDPOINTS.DEVICE_DETAIL(id), {
        method: 'PUT',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          name: editName.trim() || device?.name,
          relayLabels: editRelayLabels,
          inputLabels: editInputLabels,
        }),
      });
      if (res.ok) {
        const updated: DeviceInfo = await res.json();
        setDevice(updated);
        setSettingsOpen(false);
      } else {
        showToast('Failed to save settings.');
      }
    } catch {
      showToast('Failed to save settings.');
    } finally {
      setSettingsSaving(false);
    }
  };

  // ── Chart data ────────────────────────────────────────────────────────────
  const chartData = history.map(h => ({
    t: new Date(h.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
    p: parseFloat(h.pressure.toFixed(2)),
  }));

  const pressureMin = chartData.length ? Math.min(...chartData.map(d => d.p)) : 0;
  const pressureMax = chartData.length ? Math.max(...chartData.map(d => d.p)) : 10;

  // ─────────────────────────────────────────────────────────────────────────

  if (loading) return <LoadingSkeleton />;

  if (!device) {
    return (
      <div className="flex flex-col items-center justify-center h-64 gap-3">
        <p className="text-red-400/60 text-sm">Device not found or access denied.</p>
        <button onClick={() => router.back()} className="text-xs text-muted-foreground/50 hover:text-foreground flex items-center gap-1">
          <ArrowLeft className="h-3 w-3" /> Go back
        </button>
      </div>
    );
  }

  const rssi_     = rssiInfo(rssi);
  const relayCount = device.relayCount ?? relays.length;
  const inputCount = device.inputCount ?? inputs.length;
  const windowSec  = chartData.length * 5;

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  void tick; // trigger re-render for live "last seen"

  return (
    <div className="p-4 md:p-6 space-y-4 max-w-7xl mx-auto">

      {/* ── Error toast ─────────────────────────────────────────────────── */}
      {toastMsg && (
        <div className="fixed bottom-6 right-6 z-50 flex items-center gap-3 px-4 py-3 rounded-xl bg-red-500/15 border border-red-500/30 text-red-400 text-sm shadow-xl backdrop-blur-sm animate-in slide-in-from-bottom-2">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{toastMsg}</span>
          <button onClick={() => setToastMsg(null)} className="ml-1 hover:text-red-300 transition-colors">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* ── Header ──────────────────────────────────────────────────────── */}
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div className="flex items-center gap-3">
          <button onClick={() => router.back()} className="p-1.5 rounded-lg hover:bg-white/06 text-muted-foreground/50 hover:text-foreground transition-colors">
            <ArrowLeft className="h-4 w-4" />
          </button>
          <div>
            <h1 className="text-lg font-bold">{device.name}</h1>
            <p className="text-[11px] text-muted-foreground/40 mt-0.5">
              {[device.macAddress     && `MAC: ${device.macAddress}`,
                device.ipAddress      && `IP: ${device.ipAddress}`,
                device.firmwareVersion && `FW: v${device.firmwareVersion}`
              ].filter(Boolean).join(' · ')}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {/* Socket.io indicator */}
          <span className={`inline-flex items-center gap-1 text-[10px] font-medium px-2 py-0.5 rounded-full border ${
            socketOk ? 'text-cyan-400/70 border-cyan-500/20 bg-cyan-500/05' : 'text-muted-foreground/30 border-white/08 bg-white/02'
          }`}>
            {socketOk ? <Wifi className="h-3 w-3" /> : <WifiOff className="h-3 w-3" />}
            {socketOk ? 'Live' : 'Reconnecting'}
          </span>
          {/* Online badge */}
          <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border ${
            isOnline
              ? 'bg-green-500/10 border-green-500/25 text-green-400'
              : 'bg-white/04 border-white/10 text-muted-foreground/40'
          }`}>
            {isOnline && <span className="w-1.5 h-1.5 rounded-full bg-green-400 animate-pulse" />}
            {isOnline ? 'Online' : 'Offline'}
          </span>
          {/* Export */}
          <a
            href={`${API_ENDPOINTS.DEVICE_HISTORY_EXPORT(id)}`}
            target="_blank"
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-border/30 bg-white/04 text-[11px] text-muted-foreground/60 hover:text-foreground hover:bg-white/08 transition-colors"
          >
            <Download className="h-3 w-3" /> Export CSV
          </a>
          {/* Refresh */}
          <button
            onClick={loadDevice}
            className="p-1.5 rounded-lg border border-border/30 bg-white/04 text-muted-foreground/50 hover:text-foreground hover:bg-white/08 transition-colors"
            title="Refresh"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
          {/* Change WiFi */}
          {canControl && <button
            onClick={() => setWifiResetOpen(true)}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-amber-500/30 bg-amber-500/05 text-[11px] text-amber-400/70 hover:text-amber-400 hover:bg-amber-500/10 transition-colors"
            title="Change WiFi credentials"
          >
            <RotateCcw className="h-3 w-3" /> Change WiFi
          </button>}
        </div>
      </div>

      {/* ── Main grid ───────────────────────────────────────────────────── */}
      <div className="grid grid-cols-1 lg:grid-cols-[1fr_280px] gap-4">

        {/* Pressure chart card */}
        <div className="bg-card/60 border border-border/30 rounded-xl p-4 backdrop-blur-sm">
          <div className="flex justify-between items-start mb-3">
            <div>
              <p className="text-[10px] uppercase tracking-widest text-muted-foreground/40 font-semibold flex items-center gap-1.5">
                <Activity className="h-3 w-3" /> Pressure Sensor
              </p>
              <p className="text-3xl font-bold text-cyan-400 mt-1 font-mono">
                {pressure.toFixed(2)} <span className="text-sm text-muted-foreground/40 font-sans">bar</span>
              </p>
              <p className="text-[10px] text-muted-foreground/30 mt-0.5">
                min {pressureMin.toFixed(2)} · max {pressureMax.toFixed(2)}
              </p>
            </div>
            <div className="text-right">
              <p className="text-[10px] uppercase tracking-widest text-muted-foreground/40 font-semibold">Setpoint</p>
              <p className="text-xl font-semibold text-amber-400 mt-1 font-mono">{setpoint.toFixed(2)} bar</p>
            </div>
          </div>

          <div className="h-28">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={chartData} margin={{ top: 4, right: 0, bottom: 0, left: 0 }}>
                <defs>
                  <linearGradient id="pressGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%"  stopColor="#00e5ff" stopOpacity={0.3} />
                    <stop offset="95%" stopColor="#00e5ff" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <XAxis dataKey="t" hide />
                <YAxis hide domain={[Math.max(0, pressureMin - 0.5), pressureMax + 0.5]} />
                <Tooltip
                  contentStyle={{ background: '#0d1525', border: '1px solid rgba(0,229,255,0.2)', borderRadius: 8, fontSize: 11 }}
                  labelStyle={{ color: 'rgba(255,255,255,0.4)' }}
                  itemStyle={{ color: '#00e5ff' }}
                  formatter={(v: number) => [`${v.toFixed(2)} bar`, 'Pressure']}
                />
                {setpoint > 0 && (
                  <ReferenceLine y={setpoint} stroke="#f59e0b" strokeDasharray="4 3" strokeWidth={1} strokeOpacity={0.6} />
                )}
                <Area type="monotone" dataKey="p" stroke="#00e5ff" strokeWidth={2} fill="url(#pressGrad)" dot={false} isAnimationActive={false} />
              </AreaChart>
            </ResponsiveContainer>
          </div>
          <div className="flex justify-between text-[10px] text-muted-foreground/20 mt-1">
            <span>-{windowSec >= 60 ? `${Math.round(windowSec / 60)}min` : `${windowSec}s`}</span>
            <span>now</span>
          </div>

          {/* Setpoint slider */}
          <div className="mt-4 pt-3 border-t border-border/20">
            <div className="flex justify-between mb-1.5">
              <span className="text-[10px] uppercase tracking-widest text-muted-foreground/40 font-semibold">Setpoint control</span>
              <span className="text-[11px] text-amber-400 font-mono">{setpoint.toFixed(2)} bar</span>
            </div>
            <input
              type="range" min={0} max={10} step={0.1} value={setpoint}
              onChange={e => handleSetpointChange(Number(e.target.value))}
              disabled={!canControl}
              title={canControl ? undefined : CONTROL_DENIED_HINT}
              className="w-full accent-amber-400 disabled:opacity-50 disabled:cursor-not-allowed"
            />
            <div className="flex justify-between text-[10px] text-muted-foreground/20 mt-0.5">
              <span>0 bar</span><span>10 bar</span>
            </div>
          </div>
        </div>

        {/* Right column */}
        <div className="flex flex-col gap-4">

          {/* Device info */}
          <div className="bg-card/60 border border-border/30 rounded-xl p-4 backdrop-blur-sm space-y-2.5">
            <p className="text-[11px] font-semibold text-foreground/70 mb-1">Device Info</p>
            <div className="flex items-center gap-2">
              <span className="text-[10px] uppercase tracking-widest text-muted-foreground/40 w-16 shrink-0">RSSI</span>
              <span className="text-xs font-mono text-foreground/70">{rssi} dBm</span>
              <span className="text-[10px] font-semibold ml-0.5" style={{ color: rssi_.color }}>{rssi_.text}</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[10px] uppercase tracking-widest text-muted-foreground/40 w-16 shrink-0">Last data</span>
              <span className="text-xs text-foreground/70">{timeAgo(lastSeen)}</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[10px] uppercase tracking-widest text-muted-foreground/40 w-16 shrink-0">IP</span>
              <span className="text-xs font-mono text-foreground/70">{device.ipAddress ?? '—'}</span>
            </div>
            {device.firmwareVersion && (
              <div className="flex items-center gap-2">
                <span className="text-[10px] uppercase tracking-widest text-muted-foreground/40 w-16 shrink-0">Firmware</span>
                <span className="text-xs text-foreground/70">v{device.firmwareVersion}</span>
              </div>
            )}
            <div className="flex items-center gap-2">
              <span className="text-[10px] uppercase tracking-widest text-muted-foreground/40 w-16 shrink-0">Readings</span>
              <span className="text-xs text-foreground/70">{history.length} buffered</span>
            </div>
          </div>

          {/* Digital inputs */}
          <div className="bg-card/60 border border-border/30 rounded-xl p-4 backdrop-blur-sm">
            <p className="text-[11px] font-semibold text-foreground/70 mb-3">Digital Inputs ({inputCount})</p>
            <div className="flex flex-wrap gap-2">
              {Array.from({ length: inputCount }).map((_, i) => {
                const active = inputs[i] ?? false;
                const label  = device.inputLabels?.[i] ?? `IN${i + 1}`;
                return (
                  <div key={i} className="flex flex-col items-center gap-1">
                    <div className={`w-7 h-7 rounded-full flex items-center justify-center text-[10px] font-bold border-2 transition-all ${
                      active ? 'bg-green-500/15 border-green-400 text-green-400 shadow-[0_0_8px_rgba(34,197,94,0.3)]'
                             : 'bg-white/04 border-white/10 text-foreground/20'
                    }`}>{i + 1}</div>
                    <span className="text-[9px] text-muted-foreground/40">{label}</span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {/* ── Relay grid ──────────────────────────────────────────────────── */}
      <div className="bg-card/60 border border-border/30 rounded-xl p-4 backdrop-blur-sm">
        <div className="flex items-center justify-between mb-4">
          <p className="text-[11px] font-semibold text-foreground/70">
            Relay Control <span className="text-muted-foreground/40">({relayCount} outputs)</span>
          </p>
          {canControl ? <div className="flex gap-2">
            <button
              onClick={() => toggleAllRelays(false)}
              className="text-[11px] px-3 py-1 rounded-md border border-red-500/30 bg-red-500/08 text-red-400 hover:bg-red-500/15 transition-colors"
            >All OFF</button>
            <button
              onClick={() => setAllOnOpen(true)}
              className="text-[11px] px-3 py-1 rounded-md border border-cyan-500/30 bg-cyan-500/08 text-cyan-400 hover:bg-cyan-500/15 transition-colors"
            >All ON</button>
            {allOnOpen && (
              <AllRelaysOnDialog deviceName={device?.name ?? 'This device'} count={relayCount} onConfirm={() => toggleAllRelays(true)} onClose={closeAllOn} />
            )}
          </div> : (
            <span className="text-[10px] px-2 py-0.5 rounded-md border border-border/40 text-muted-foreground" title={CONTROL_DENIED_HINT}>View only</span>
          )}
        </div>
        <div className="grid grid-cols-4 sm:grid-cols-8 gap-2">
          {Array.from({ length: relayCount }).map((_, i) => {
            const on      = relays[i] ?? false;
            const pending = pendingRelay === i;
            const label   = device.relayLabels?.[i] ?? `R${i + 1}`;
            return (
              <button
                key={i}
                onClick={() => toggleRelay(i)}
                disabled={pendingRelay !== null || !canControl}
                title={canControl ? undefined : CONTROL_DENIED_HINT}
                className={`flex flex-col items-center py-2.5 px-1 rounded-lg border transition-all select-none ${
                  pending ? 'opacity-50 scale-95' :
                  on      ? 'bg-cyan-500/12 border-cyan-500/35 text-cyan-400 shadow-[0_0_12px_rgba(0,229,255,0.15)] hover:bg-cyan-500/18'
                          : 'bg-white/04 border-white/10 text-foreground/25 hover:border-white/20 hover:bg-white/06'
                }`}
              >
                <span className="text-[9px] text-muted-foreground/40 mb-1">{label}</span>
                <span className={`text-[12px] font-bold transition-colors ${on ? 'text-cyan-400' : 'text-foreground/25'}`}>
                  {pending ? '…' : on ? 'ON' : 'OFF'}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* ── Settings Panel ──────────────────────────────────────────── */}
      <div className="bg-card/60 border border-border/30 rounded-xl overflow-hidden backdrop-blur-sm">
        <button
          onClick={() => setSettingsOpen(v => !v)}
          className="w-full flex items-center justify-between px-4 py-3 text-left hover:bg-white/04 transition-colors"
        >
          <div className="flex items-center gap-2">
            <Settings className="h-3.5 w-3.5 text-muted-foreground/50" />
            <span className="text-[11px] font-semibold text-foreground/70">Device Settings</span>
          </div>
          {settingsOpen ? <ChevronUp className="h-3.5 w-3.5 text-muted-foreground/40" /> : <ChevronDown className="h-3.5 w-3.5 text-muted-foreground/40" />}
        </button>
        {settingsOpen && (
          <div className="px-4 pb-4 border-t border-border/20 pt-4 space-y-4">
            <div>
              <label className="block text-[10px] uppercase tracking-widest text-muted-foreground/40 font-semibold mb-1.5">Device Name</label>
              <input
                className="w-full px-3 py-2 text-sm bg-background/60 border border-border/50 rounded-xl focus:border-cyan-500/40 focus:ring-1 focus:ring-cyan-500/20 outline-none transition-colors"
                value={editName}
                onChange={e => setEditName(e.target.value)}
                placeholder="Device name"
              />
            </div>
            <div>
              <label className="block text-[10px] uppercase tracking-widest text-muted-foreground/40 font-semibold mb-1.5">
                Relay Labels <span className="normal-case tracking-normal text-muted-foreground/30">(leave blank for default)</span>
              </label>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {Array.from({ length: device.relayCount ?? 8 }).map((_, i) => (
                  <div key={i} className="flex items-center gap-1.5">
                    <span className="text-[10px] text-muted-foreground/40 w-6 shrink-0">R{i + 1}</span>
                    <input
                      className="flex-1 min-w-0 px-2 py-1.5 text-xs bg-background/60 border border-border/50 rounded-lg focus:border-cyan-500/40 outline-none transition-colors"
                      value={editRelayLabels[i] ?? ''}
                      onChange={e => { const a = [...editRelayLabels]; a[i] = e.target.value; setEditRelayLabels(a); }}
                      placeholder={`R${i + 1}`}
                    />
                  </div>
                ))}
              </div>
            </div>
            <div>
              <label className="block text-[10px] uppercase tracking-widest text-muted-foreground/40 font-semibold mb-1.5">
                Input Labels <span className="normal-case tracking-normal text-muted-foreground/30">(leave blank for default)</span>
              </label>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {Array.from({ length: device.inputCount ?? 7 }).map((_, i) => (
                  <div key={i} className="flex items-center gap-1.5">
                    <span className="text-[10px] text-muted-foreground/40 w-6 shrink-0">I{i + 1}</span>
                    <input
                      className="flex-1 min-w-0 px-2 py-1.5 text-xs bg-background/60 border border-border/50 rounded-lg focus:border-cyan-500/40 outline-none transition-colors"
                      value={editInputLabels[i] ?? ''}
                      onChange={e => { const a = [...editInputLabels]; a[i] = e.target.value; setEditInputLabels(a); }}
                      placeholder={`IN${i + 1}`}
                    />
                  </div>
                ))}
              </div>
            </div>
            <div className="flex justify-end pt-1">
              <button
                onClick={handleSaveSettings}
                disabled={settingsSaving}
                className="flex items-center gap-2 px-4 py-2 text-sm font-semibold bg-cyan-500/10 text-cyan-400 border border-cyan-500/25 rounded-xl hover:bg-cyan-500/20 transition-all disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                {settingsSaving ? 'Saving…' : 'Save Settings'}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* ── Change WiFi confirmation modal ──────────────────────────── */}
      {wifiResetOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm">
          <div className="bg-card border border-border/50 rounded-2xl shadow-2xl p-6 max-w-sm w-full">
            <h3 className="font-bold text-base mb-2">Change WiFi Network?</h3>
            <p className="text-sm text-muted-foreground mb-1">
              This will send a command to the ESP32 to clear its WiFi credentials and restart into setup mode.
            </p>
            <p className="text-xs text-amber-400/70 mb-6">
              The device will go offline and broadcast <span className="font-mono font-semibold">SpaceIoT_Setup</span> hotspot. Connect to it and open <span className="font-mono">192.168.10.1</span> to enter new WiFi credentials.
            </p>
            <div className="flex justify-end gap-3">
              <button
                onClick={() => setWifiResetOpen(false)}
                className="px-4 py-2 text-sm rounded-lg border border-border/50 hover:bg-muted transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={handleWifiReset}
                disabled={wifiResetting}
                className="px-4 py-2 text-sm font-medium bg-amber-500/15 text-amber-400 border border-amber-500/30 rounded-lg hover:bg-amber-500/25 transition-colors disabled:opacity-50"
              >
                {wifiResetting ? 'Sending…' : 'Reset WiFi'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
