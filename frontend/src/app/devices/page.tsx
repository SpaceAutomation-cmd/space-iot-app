'use client';

import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Radio, Wifi, Bluetooth, Signal, Plus, Network, RefreshCw,
  X, Loader2, AlertCircle,
  Pencil, Trash2, Check, Satellite, Server, MapPin,
  Download, FileDown, CheckSquare, Square, FileJson, FileText as FileCsv, Info,
  Cpu,
} from 'lucide-react';
import { ScadaDeviceCard, ChangeWifiModal } from '@/components/network-devices/ScadaDeviceCard';
import { MainLayout } from '@/components/MainLayout';
import { AppDispatch, RootState } from '@/store/store';
import {
  fetchNetworkDevices,
  fetchNetworkDeviceStats,
  deleteNetworkDevice,
  NetworkProtocol,
  NetworkDevice,
} from '@/store/slices/networkDeviceSlice';
import {
  fetchTTNApplications,
  fetchTTNDevices,
  fetchTTNGateways,
  syncTTNDevices,
  setSelectedApplication,
  createTTNDevice,
  updateTTNGateway,
  deleteTTNGateway,
  deleteTTNDevice,
  clearError,
  clearSuccess,
  TTNApplication,
  TTNDevice,
  TTNGateway,
} from '@/store/slices/ttnSlice';
import { fetchManifolds } from '@/store/slices/manifoldSlice';
import { API_ENDPOINTS } from '@/lib/config';
import { apiFetch, getAccessToken } from '@/lib/apiFetch';
import { DeviceSection } from '@/components/network-devices/DeviceSection';
import { AddDeviceModal } from '@/components/network-devices/AddDeviceModal';
import { LoRaWANCard } from '@/components/network-devices/LoRaWANCard';
import { useSocketTTN } from '@/hooks/useSocketTTN';
import { useRole } from '@/hooks/useRole';
import { ControllerDeviceSection } from '@/components/network-devices/ControllerDeviceSection';
import { ConfirmDeleteDialog, RegisterDeviceDialog, type DeleteRequest } from '@/components/network-devices/HubDialogs';
import { RegisterControllerModal } from '@/components/controllers/RegisterControllerModal';
import { GroundSitesManagerDialog } from '@/components/ground-monitoring/GroundSitesManagerDialog';
import { canCalibrateGroundSite } from '@/lib/groundCalibrationBridge';
import { deleteControllerApi } from '@/lib/controllerRegistryApi';
import { apiErrorMessage, deletePolicy, isControllerDevice, registrationOptions, type RegisterKind } from '@/lib/deviceHub';

// ─── Stats / Tab config ────────────────────────────────────────────────────────

type DevicesTab = NetworkProtocol | 'esp32' | 'controllers';

const STAT_META: {
  key: 'lorawan' | 'wifi' | 'bluetooth' | 'gsm' | 'esp32' | 'controllers';
  label: string;
  icon: React.ReactNode;
  color: string;
  protocol: DevicesTab;
  accentBg: string;
  accentRing: string;
}[] = [
  { key: 'lorawan', label: 'LoRaWAN', icon: <Radio className="w-4 h-4" />, color: 'text-violet-500', protocol: 'lorawan', accentBg: 'from-violet-500/20 to-fuchsia-500/10', accentRing: 'ring-violet-500/30' },
  { key: 'wifi', label: 'Wi-Fi', icon: <Wifi className="w-4 h-4" />, color: 'text-sky-500', protocol: 'wifi', accentBg: 'from-sky-500/20 to-cyan-500/10', accentRing: 'ring-sky-500/30' },
  { key: 'bluetooth', label: 'Bluetooth', icon: <Bluetooth className="w-4 h-4" />, color: 'text-blue-500', protocol: 'bluetooth', accentBg: 'from-blue-500/20 to-indigo-500/10', accentRing: 'ring-blue-500/30' },
  { key: 'gsm', label: 'GSM', icon: <Signal className="w-4 h-4" />, color: 'text-emerald-500', protocol: 'gsm', accentBg: 'from-emerald-500/20 to-teal-500/10', accentRing: 'ring-emerald-500/30' },
  { key: 'esp32', label: 'ESP32', icon: <Cpu className="w-4 h-4" />, color: 'text-cyan-500', protocol: 'esp32', accentBg: 'from-cyan-500/20 to-sky-500/10', accentRing: 'ring-cyan-500/30' },
  { key: 'controllers', label: '4G Controllers', icon: <Server className="w-4 h-4" />, color: 'text-emerald-500', protocol: 'controllers', accentBg: 'from-emerald-500/20 to-lime-500/10', accentRing: 'ring-emerald-500/30' },
];

// ─── Create Device Modal ───────────────────────────────────────────────────────

const LORAWAN_VERSIONS = [
  { value: 'MAC_V1_0_2', label: '1.0.2' },
  { value: 'MAC_V1_0_3', label: '1.0.3 (recommended)' },
  { value: 'MAC_V1_0_4', label: '1.0.4' },
  { value: 'MAC_V1_1', label: '1.1' },
];

const PHY_VERSIONS: Record<string, { value: string; label: string }[]> = {
  MAC_V1_0_2: [
    { value: 'PHY_V1_0_2_REV_A', label: '1.0.2-a' },
    { value: 'PHY_V1_0_2_REV_B', label: '1.0.2-b' },
  ],
  MAC_V1_0_3: [
    { value: 'PHY_V1_0_3_REV_A', label: '1.0.3-a (recommended)' },
  ],
  MAC_V1_0_4: [
    { value: 'PHY_V1_0_3_REV_A', label: '1.0.3-a' },
  ],
  MAC_V1_1: [
    { value: 'PHY_V1_1_REV_A', label: '1.1-a' },
    { value: 'PHY_V1_1_REV_B', label: '1.1-b' },
  ],
};

function CreateDeviceModal({
  open,
  applicationId,
  ttnRegion,
  loading,
  error,
  onClose,
  onSubmit,
}: {
  open: boolean;
  applicationId: string;
  ttnRegion: string;
  loading: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (data: {
    applicationId: string;
    deviceId: string;
    name: string;
    description?: string;
    devEui: string;
    joinEui: string;
    appKey?: string;
    lorawanVersion: string;
    phyVersion: string;
  }) => void;
}) {
  const [deviceId, setDeviceId] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [devEui, setDevEui] = useState('');
  const [joinEui, setJoinEui] = useState('');
  const [appKey, setAppKey] = useState('');
  const [lorawanVersion, setLorawanVersion] = useState('MAC_V1_0_3');
  const [phyVersion, setPhyVersion] = useState('PHY_V1_0_3_REV_A');

  // Reset form when modal opens
  useEffect(() => {
    if (open) {
      setDeviceId('');
      setName('');
      setDescription('');
      setDevEui('');
      setJoinEui('');
      setAppKey('');
      setLorawanVersion('MAC_V1_0_3');
      setPhyVersion('PHY_V1_0_3_REV_A');
    }
  }, [open]);

  // Update phyVersion when lorawanVersion changes
  useEffect(() => {
    const versions = PHY_VERSIONS[lorawanVersion];
    if (versions?.length) setPhyVersion(versions[0].value);
  }, [lorawanVersion]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onSubmit({
      applicationId,
      deviceId: deviceId.trim().toLowerCase().replace(/\s+/g, '-'),
      name: name.trim(),
      description: description.trim() || undefined,
      devEui: devEui.trim().replace(/:/g, ''),
      joinEui: joinEui.trim().replace(/:/g, ''),
      appKey: appKey.trim().replace(/:/g, '') || undefined,
      lorawanVersion,
      phyVersion,
    });
  };

  const inputClass = 'w-full px-3 py-2 text-sm bg-background/60 border border-border/50 rounded-xl focus:border-violet-500/40 focus:ring-1 focus:ring-violet-500/20 outline-none transition-colors font-mono placeholder:font-sans placeholder:text-muted-foreground/50';
  const labelClass = 'block text-[11px] font-semibold uppercase tracking-widest text-muted-foreground mb-1.5';

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
        >
          <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={onClose} />
          <motion.div
            className="relative bg-card border border-border/60 rounded-2xl w-full max-w-lg shadow-2xl overflow-hidden"
            initial={{ scale: 0.96, y: 12 }}
            animate={{ scale: 1, y: 0 }}
            exit={{ scale: 0.96, y: 12 }}
          >
            {/* Header accent */}
            <div className="h-px bg-gradient-to-r from-violet-400 via-purple-500 to-fuchsia-400" />

            <div className="px-6 pt-5 pb-4 flex items-center justify-between border-b border-border/40">
              <div className="flex items-center gap-3">
                <div className="p-2 rounded-xl bg-violet-500/10 border border-violet-500/20">
                  <Radio className="w-4 h-4 text-violet-400" />
                </div>
                <div>
                  <h2 className="text-base font-bold">Register LoRaWAN Device</h2>
                  <p className="text-[11px] text-muted-foreground mt-0.5">
                    Creates device on TTN ({ttnRegion}) and registers locally
                  </p>
                </div>
              </div>
              <button onClick={onClose} className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted transition-colors">
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSubmit} className="px-6 py-5 space-y-4 max-h-[60vh] overflow-y-auto">
              {error && (
                <div className="flex items-start gap-2.5 px-3 py-2.5 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 text-sm">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  {error}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className={labelClass}>Device ID *</label>
                  <input
                    className={inputClass}
                    placeholder="my-sensor-01"
                    value={deviceId}
                    onChange={(e) => setDeviceId(e.target.value)}
                    required
                    pattern="[a-z0-9]([a-z0-9-]{0,36}[a-z0-9])?"
                    title="Lowercase alphanumeric and hyphens"
                  />
                </div>
                <div>
                  <label className={labelClass}>Display Name *</label>
                  <input
                    className={`${inputClass} font-sans`}
                    placeholder="My Sensor"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    required
                  />
                </div>
              </div>

              <div>
                <label className={labelClass}>Description</label>
                <input
                  className={`${inputClass} font-sans`}
                  placeholder="Optional description"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className={labelClass}>Dev EUI * <span className="normal-case font-normal text-muted-foreground/60">(16 hex)</span></label>
                  <input
                    className={inputClass}
                    placeholder="AABBCCDDEEFF0011"
                    value={devEui}
                    onChange={(e) => setDevEui(e.target.value)}
                    required
                    maxLength={23}
                  />
                </div>
                <div>
                  <label className={labelClass}>Join EUI * <span className="normal-case font-normal text-muted-foreground/60">(16 hex)</span></label>
                  <input
                    className={inputClass}
                    placeholder="0000000000000000"
                    value={joinEui}
                    onChange={(e) => setJoinEui(e.target.value)}
                    required
                    maxLength={23}
                  />
                </div>
              </div>

              <div>
                <label className={labelClass}>App Key <span className="normal-case font-normal text-muted-foreground/60">(32 hex, optional — for OTAA key provisioning)</span></label>
                <input
                  className={inputClass}
                  placeholder="Leave empty to configure keys in TTN console"
                  value={appKey}
                  onChange={(e) => setAppKey(e.target.value)}
                  maxLength={47}
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className={labelClass}>LoRaWAN Version</label>
                  <select
                    className={`${inputClass} font-sans appearance-none cursor-pointer dark:[color-scheme:dark]`}
                    value={lorawanVersion}
                    onChange={(e) => setLorawanVersion(e.target.value)}
                  >
                    {LORAWAN_VERSIONS.map((v) => (
                      <option key={v.value} value={v.value}>{v.label}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className={labelClass}>PHY Version</label>
                  <select
                    className={`${inputClass} font-sans appearance-none cursor-pointer dark:[color-scheme:dark]`}
                    value={phyVersion}
                    onChange={(e) => setPhyVersion(e.target.value)}
                  >
                    {(PHY_VERSIONS[lorawanVersion] || []).map((v) => (
                      <option key={v.value} value={v.value}>{v.label}</option>
                    ))}
                  </select>
                </div>
              </div>

              <p className="text-[10px] text-muted-foreground/60 leading-relaxed">
                Device will be registered on the TTN Identity, Network, and Application servers.
                If App Key is provided, it will also be provisioned on the Join Server.
                Frequency plan is automatically selected based on your TTN region ({ttnRegion}).
              </p>
            </form>

            <div className="px-6 pb-5 flex gap-2.5 border-t border-border/40 pt-4">
              <button
                type="button"
                onClick={onClose}
                disabled={loading}
                className="flex-1 px-4 py-2.5 text-sm rounded-xl border border-border/50 hover:bg-muted transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={handleSubmit as unknown as React.MouseEventHandler<HTMLButtonElement>}
                disabled={loading || !deviceId || !name || !devEui || !joinEui}
                className="flex-1 flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold bg-violet-500/10 text-violet-400 border border-violet-500/25 rounded-xl hover:bg-violet-500/20 transition-all disabled:opacity-50"
              >
                {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Radio className="w-4 h-4" />}
                Register Device
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

// ─── Gateway helpers ──────────────────────────────────────────────────────────

const GW_ONLINE_MS = 15 * 60 * 1000;
function gwIsOnline(lastSeen?: string | null): boolean {
  if (!lastSeen) return false;
  return Date.now() - new Date(lastSeen).getTime() < GW_ONLINE_MS;
}
function gwFmtDate(ds?: string | null): string {
  if (!ds) return '—';
  return new Date(ds).toLocaleString();
}

// ─── Gateway Card ─────────────────────────────────────────────────────────────

function GatewayCard({
  gateway,
  onRename,
  onDelete,
}: {
  gateway: TTNGateway;
  onRename: (gw: TTNGateway, name: string) => Promise<void>;
  onDelete: (gw: TTNGateway) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [editName, setEditName] = useState(gateway.name);
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    if (!editName.trim()) return;
    setSaving(true);
    try {
      await onRename(gateway, editName.trim());
      setEditing(false);
    } finally {
      setSaving(false);
    }
  };

  const online = gwIsOnline(gateway.lastSeen);

  return (
    <motion.div
      className="p-5 rounded-xl bg-card/50 backdrop-blur-sm border border-border/50 hover:border-emerald-500/30 transition-all"
      initial={{ opacity: 0, scale: 0.95 }}
      animate={{ opacity: 1, scale: 1 }}
    >
      {/* ── Header ────────────────────────────────────────── */}
      <div className="flex items-start justify-between mb-4">
        <div className="flex items-center gap-3 flex-1 min-w-0">
          <div className="p-2 rounded-lg bg-emerald-500/10 shrink-0">
            <Server className="h-5 w-5 text-emerald-500" />
          </div>
          <div className="min-w-0 flex-1">
            {editing ? (
              <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                <input
                  type="text"
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleSave();
                    if (e.key === 'Escape') setEditing(false);
                  }}
                  className="px-2 py-0.5 rounded-lg text-sm bg-background/80 border border-emerald-500/40 w-full font-semibold outline-none"
                  autoFocus
                />
                <button
                  onClick={handleSave}
                  disabled={saving || !editName.trim()}
                  className="p-1 text-emerald-500 hover:text-emerald-400 shrink-0 disabled:opacity-50"
                >
                  {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                </button>
                <button
                  onClick={() => { setEditing(false); setEditName(gateway.name); }}
                  className="p-1 text-muted-foreground hover:text-foreground shrink-0"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            ) : (
              <div className="flex items-center gap-1.5">
                <h4 className="font-semibold text-sm truncate">{gateway.name || gateway.gatewayId}</h4>
                <button
                  onClick={() => { setEditing(true); setEditName(gateway.name); }}
                  className="p-0.5 text-muted-foreground hover:text-foreground transition-colors shrink-0"
                  title="Rename gateway"
                >
                  <Pencil className="h-3 w-3" />
                </button>
              </div>
            )}
            <p className="text-xs font-mono text-muted-foreground truncate">{gateway.gatewayId}</p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 ml-2 shrink-0">
          <span className={`px-2 py-1 rounded-full text-xs flex items-center gap-1 ${
            online ? 'bg-green-500/10 text-green-500' : 'bg-slate-500/10 text-slate-500'
          }`}>
            <span className={`h-1.5 w-1.5 rounded-full ${online ? 'bg-green-500' : 'bg-slate-500'}`} />
            {online ? 'Online' : 'Offline'}
          </span>
          <button
            onClick={() => onDelete(gateway)}
            className="p-1 text-muted-foreground hover:text-red-500 transition-colors"
            title="Remove from local tracking"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* ── Fields ────────────────────────────────────────── */}
      <div className="space-y-1.5 text-sm">
        <div className="flex justify-between">
          <span className="text-muted-foreground">Connected Time</span>
          <span className="text-xs">
            {online && (gateway.connectedSince || gateway.firstSeen)
              ? gwFmtDate(gateway.connectedSince || gateway.firstSeen)
              : '-'}
          </span>
        </div>

        <div className="flex justify-between">
          <span className="text-muted-foreground">Last Update</span>
          <span className="text-xs">{gwFmtDate(gateway.lastSeen)}</span>
        </div>

        {!online && gateway.lastSeen && (
          <div className="flex justify-between">
            <span className="text-muted-foreground text-orange-400/80">Disconnected</span>
            <span className="text-xs text-orange-400/80">{gwFmtDate(gateway.lastSeen)}</span>
          </div>
        )}

        {gateway.location && (
          <div className="flex justify-between">
            <span className="text-muted-foreground flex items-center gap-1">
              <MapPin className="h-3 w-3" /> Location
            </span>
            <span className="text-xs">
              {gateway.location.latitude.toFixed(4)}, {gateway.location.longitude.toFixed(4)}
            </span>
          </div>
        )}

        <div className="flex justify-between">
          <span className="text-muted-foreground">Total Uplinks</span>
          <span className="font-semibold">{gateway.metrics.totalUplinksSeen}</span>
        </div>
      </div>

      {/* ── Footer ────────────────────────────────────────── */}
      <div className="mt-3 pt-3 border-t border-border/50 flex items-center justify-between">
        <span className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground/50">
          Gateway
        </span>
        <span className="text-[10px] text-muted-foreground/40">
          Remove from local tracking via ✕
        </span>
      </div>
    </motion.div>
  );
}

// ─── Gateway Section ──────────────────────────────────────────────────────────

function GatewaySection({
  gateways,
  loading,
  onRename,
  onDelete,
}: {
  gateways: TTNGateway[];
  loading: boolean;
  onRename: (gw: TTNGateway, name: string) => Promise<void>;
  onDelete: (gw: TTNGateway) => void;
}) {
  if (loading) {
    return (
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {[1, 2, 3].map((i) => (
          <div key={i} className="h-52 bg-muted/30 rounded-xl animate-pulse" />
        ))}
      </div>
    );
  }

  if (gateways.length === 0) {
    return (
      <div className="flex flex-col items-center py-12 text-muted-foreground text-center">
        <Server className="h-12 w-12 mb-4 opacity-30" />
        <p className="text-sm">No gateways discovered yet.</p>
        <p className="text-xs mt-1 opacity-60">Gateways appear automatically when uplinks are received.</p>
      </div>
    );
  }

  const onlineCount = gateways.filter((g) => gwIsOnline(g.lastSeen)).length;
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <span className="text-xs font-semibold text-muted-foreground uppercase tracking-widest">
          {gateways.length} gateway{gateways.length !== 1 ? 's' : ''}
        </span>
        <span className="h-1 w-1 rounded-full bg-border/60" />
        <span className={`text-xs font-medium ${onlineCount > 0 ? 'text-green-500' : 'text-muted-foreground'}`}>
          {onlineCount} online
        </span>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {gateways.map((gw) => (
          <GatewayCard key={gw._id} gateway={gw} onRename={onRename} onDelete={onDelete} />
        ))}
      </div>
    </div>
  );
}

// ─── Export Modal ─────────────────────────────────────────────────────────────

function ExportModal({
  open,
  application,
  devices,
  onClose,
}: {
  open: boolean;
  application: TTNApplication | null;
  devices: TTNDevice[];
  onClose: () => void;
}) {
  const [format, setFormat] = useState<'csv' | 'json'>('csv');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [exporting, setExporting] = useState(false);
  const [allSelected, setAllSelected] = useState(true);

  // Reset when modal opens
  React.useEffect(() => {
    if (open) {
      setAllSelected(true);
      setSelectedIds(new Set());
      setFormat('csv');
    }
  }, [open]);

  const effectiveIds = allSelected ? devices.map((d) => d.deviceId) : Array.from(selectedIds);

  const toggleDevice = (id: string) => {
    setAllSelected(false);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const toggleAll = () => {
    if (allSelected) {
      setAllSelected(false);
      setSelectedIds(new Set());
    } else {
      setAllSelected(true);
      setSelectedIds(new Set());
    }
  };

  const handleExport = async () => {
    if (!application || effectiveIds.length === 0) return;
    setExporting(true);
    try {
      const ids = allSelected ? '' : effectiveIds.join(',');
      const url = `${API_ENDPOINTS.TTN_DEVICES_EXPORT(application.applicationId)}?format=${format}${ids ? `&ids=${ids}` : ''}`;
      const res = await apiFetch(url);
      if (!res.ok) throw new Error('Export failed');
      const blob = await res.blob();
      const href = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = href;
      a.download = `ttn-devices-${application.applicationId}-${new Date().toISOString().split('T')[0]}.${format}`;
      a.click();
      URL.revokeObjectURL(href);
      onClose();
    } finally {
      setExporting(false);
    }
  };

  const selectedCount = allSelected ? devices.length : selectedIds.size;

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
        >
          <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={onClose} />
          <motion.div
            className="relative bg-card border border-border/60 rounded-2xl w-full max-w-lg shadow-2xl overflow-hidden flex flex-col max-h-[85vh]"
            initial={{ scale: 0.96, y: 12 }}
            animate={{ scale: 1, y: 0 }}
            exit={{ scale: 0.96, y: 12 }}
          >
            {/* Header accent */}
            <div className="h-px bg-gradient-to-r from-violet-400 via-brand-500 to-cyan-400" />

            {/* Header */}
            <div className="px-6 pt-5 pb-4 flex items-center justify-between border-b border-border/40 shrink-0">
              <div className="flex items-center gap-3">
                <div className="p-2 rounded-xl bg-violet-500/10 border border-violet-500/20">
                  <FileDown className="w-4 h-4 text-violet-400" />
                </div>
                <div>
                  <h2 className="text-base font-bold">Export Devices</h2>
                  <p className="text-[11px] text-muted-foreground mt-0.5">
                    {application?.name} · TTN-compatible format
                  </p>
                </div>
              </div>
              <button onClick={onClose} className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted transition-colors">
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Body */}
            <div className="px-6 py-5 space-y-5 overflow-y-auto flex-1">

              {/* Format picker */}
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-widest text-muted-foreground mb-2">Export Format</p>
                <div className="grid grid-cols-2 gap-2">
                  {([
                    { key: 'csv' as const, Icon: FileCsv, label: 'CSV', desc: 'Import directly into TTN console' },
                    { key: 'json' as const, Icon: FileJson, label: 'JSON', desc: 'Structured data for scripting' },
                  ]).map(({ key, Icon, label, desc }) => (
                    <button
                      key={key}
                      onClick={() => setFormat(key)}
                      className={`flex items-start gap-3 p-3 rounded-xl border text-left transition-all ${
                        format === key
                          ? 'border-violet-500/40 bg-violet-500/10 ring-1 ring-violet-500/20'
                          : 'border-border/40 bg-muted/20 hover:border-border/60'
                      }`}
                    >
                      <Icon className={`w-4 h-4 mt-0.5 shrink-0 ${format === key ? 'text-violet-400' : 'text-muted-foreground'}`} />
                      <div>
                        <p className={`text-sm font-semibold ${format === key ? 'text-violet-400' : ''}`}>{label}</p>
                        <p className="text-[10px] text-muted-foreground/70 mt-0.5">{desc}</p>
                      </div>
                    </button>
                  ))}
                </div>
              </div>

              {/* Device selection */}
              <div>
                <div className="flex items-center justify-between mb-2">
                  <p className="text-[11px] font-semibold uppercase tracking-widest text-muted-foreground">
                    Select Devices
                  </p>
                  <button
                    onClick={toggleAll}
                    className="flex items-center gap-1.5 text-xs text-brand-400 hover:text-brand-300 transition-colors"
                  >
                    {allSelected
                      ? <><CheckSquare className="w-3.5 h-3.5" />Deselect All</>
                      : <><Square className="w-3.5 h-3.5" />Select All</>
                    }
                  </button>
                </div>

                {devices.length === 0 ? (
                  <p className="text-sm text-muted-foreground text-center py-4">No devices in this application.</p>
                ) : (
                  <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                    {devices.map((d) => {
                      const checked = allSelected || selectedIds.has(d.deviceId);
                      return (
                        <button
                          key={d._id}
                          onClick={() => toggleDevice(d.deviceId)}
                          className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-xl border text-left transition-all ${
                            checked
                              ? 'border-violet-500/30 bg-violet-500/5'
                              : 'border-border/30 bg-muted/10 hover:border-border/50'
                          }`}
                        >
                          {checked
                            ? <CheckSquare className="w-4 h-4 text-violet-400 shrink-0" />
                            : <Square className="w-4 h-4 text-muted-foreground/40 shrink-0" />
                          }
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-medium truncate">{d.name}</p>
                            <p className="text-[10px] font-mono text-muted-foreground/60 truncate">{d.deviceId}</p>
                          </div>
                          <div className="text-right shrink-0">
                            <p className="text-[10px] font-mono text-muted-foreground/50 truncate max-w-[100px]">{d.devEui}</p>
                            <span className={`text-[9px] font-bold ${d.isOnline ? 'text-emerald-400' : 'text-slate-500'}`}>
                              {d.isOnline ? '● ONLINE' : '○ OFFLINE'}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* AppKey warning */}
              <div className="flex items-start gap-2.5 px-3 py-2.5 rounded-xl border border-amber-500/20 bg-amber-500/5 text-xs text-amber-400/90">
                <Info className="w-4 h-4 shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold mb-0.5">AppKey not included</p>
                  <p className="text-amber-400/70 leading-relaxed">
                    AppKeys are secrets managed by TTN and are never stored here. After importing into TTN,
                    you must configure each device&apos;s AppKey separately in the TTN console or OTAA credentials.
                  </p>
                </div>
              </div>

              {/* CSV field preview */}
              {format === 'csv' && (
                <div className="rounded-xl border border-border/40 bg-muted/20 p-3">
                  <p className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground mb-2">Exported columns</p>
                  <div className="flex flex-wrap gap-1.5">
                    {['id','dev_eui','join_eui','name','frequency_plan_id','lorawan_version','lorawan_phy_version','app_key*','brand_id','model_id','hardware_version','firmware_version','band_id'].map((col) => (
                      <span key={col} className={`px-2 py-0.5 rounded text-[10px] font-mono border ${
                        col === 'app_key*'
                          ? 'border-amber-500/30 bg-amber-500/10 text-amber-400'
                          : 'border-border/40 bg-muted/30 text-muted-foreground'
                      }`}>{col}</span>
                    ))}
                  </div>
                  <p className="text-[9px] text-muted-foreground/50 mt-2">* app_key column will be empty</p>
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="px-6 pb-5 pt-4 flex items-center justify-between border-t border-border/40 shrink-0">
              <span className="text-xs text-muted-foreground">
                <span className="font-bold text-foreground">{selectedCount}</span> device{selectedCount !== 1 ? 's' : ''} selected
              </span>
              <div className="flex gap-2.5">
                <button
                  onClick={onClose}
                  disabled={exporting}
                  className="px-4 py-2 text-sm rounded-xl border border-border/50 hover:bg-muted transition-colors disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  onClick={handleExport}
                  disabled={exporting || selectedCount === 0}
                  className="flex items-center gap-2 px-4 py-2 text-sm font-semibold bg-violet-500/10 text-violet-400 border border-violet-500/25 rounded-xl hover:bg-violet-500/20 transition-all disabled:opacity-50"
                >
                  {exporting
                    ? <Loader2 className="w-4 h-4 animate-spin" />
                    : <Download className="w-4 h-4" />
                  }
                  Export {format.toUpperCase()}
                </button>
              </div>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

// ─── LoRaWAN Section ──────────────────────────────────────────────────────────

function LoRaWANSection({
  applications,
  selectedApplication,
  devices,
  gateways,
  loading,
  syncLoading,
  onSelectApp,
  onSync,
  onDeviceClick,
  onCreateDevice,
  onExport,
  onRenameGateway,
  onDeleteGateway,
  onDeleteDevice,
}: {
  applications: TTNApplication[];
  selectedApplication: TTNApplication | null;
  devices: TTNDevice[];
  gateways: TTNGateway[];
  loading: boolean;
  syncLoading: boolean;
  onSelectApp: (app: TTNApplication) => void;
  onSync: () => void;
  onDeviceClick: (device: TTNDevice) => void;
  onCreateDevice: () => void;
  onExport: () => void;
  onRenameGateway: (gw: TTNGateway, name: string) => Promise<void>;
  onDeleteGateway: (gw: TTNGateway) => void;
  onDeleteDevice?: (device: TTNDevice) => void;
}) {
  const [loraSubTab, setLoraSubTab] = useState<'devices' | 'gateways'>('devices');

  if (applications.length === 0) {
    return (
      <motion.div
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        className="flex flex-col items-center justify-center py-20 text-center"
      >
        <div className="text-5xl mb-4">📡</div>
        <h3 className="text-base font-semibold mb-1">No TTN Applications</h3>
        <p className="text-sm text-muted-foreground mb-6 max-w-xs">
          Connect a TTN application first to see your LoRaWAN devices here.
        </p>
        <Link
          href="/ttn"
          className="flex items-center gap-2 px-4 py-2 text-sm font-medium btn-primary bg-primary text-primary-foreground rounded-xl hover:bg-primary/90 transition-colors"
        >
          <Radio className="w-4 h-4" />
          Go to TTN Management
        </Link>
      </motion.div>
    );
  }

  const onlineCount = devices.filter((d) => d.isOnline).length;

  return (
    <div className="space-y-4">
      {/* Controls row */}
      <div className="flex flex-col sm:flex-row gap-3 items-start sm:items-center">
        <div className="flex-1">
          <select
            value={selectedApplication?._id ?? ''}
            onChange={(e) => {
              const app = applications.find((a) => a._id === e.target.value);
              if (app) onSelectApp(app);
            }}
            className="w-full max-w-xs px-3 py-2 text-sm bg-card/80 border border-border/50 rounded-xl focus:border-violet-500/40 focus:ring-1 focus:ring-violet-500/20 outline-none transition-colors appearance-none cursor-pointer dark:[color-scheme:dark]"
          >
            {!selectedApplication && <option value="">Select application…</option>}
            {applications.map((app) => (
              <option key={app._id} value={app._id}>
                {app.name} ({app.applicationId})
              </option>
            ))}
          </select>
        </div>

        <div className="flex gap-2">
          {selectedApplication && (
            <>
              <button
                onClick={onSync}
                disabled={syncLoading}
                className="flex items-center gap-2 px-4 py-2 text-sm font-medium bg-violet-500/10 text-violet-400 border border-violet-500/20 rounded-xl hover:bg-violet-500/20 transition-all disabled:opacity-50"
              >
                <RefreshCw className={`w-4 h-4 ${syncLoading ? 'animate-spin' : ''}`} />
                Sync
              </button>
              <button
                onClick={onCreateDevice}
                className="flex items-center gap-2 px-4 py-2 text-sm font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 rounded-xl hover:bg-emerald-500/20 transition-all"
              >
                <Plus className="w-4 h-4" />
                New Device
              </button>
              <button
                onClick={onExport}
                className="flex items-center gap-2 px-4 py-2 text-sm font-medium bg-violet-500/10 text-violet-400 border border-violet-500/20 rounded-xl hover:bg-violet-500/20 transition-all"
              >
                <Download className="w-4 h-4" />
                Export
              </button>
            </>
          )}
        </div>
      </div>

      {/* Sub-tab switcher */}
      {selectedApplication && (
        <div className="flex gap-1 p-1 rounded-xl border border-border/40 bg-muted/20 w-fit">
          {(['devices', 'gateways'] as const).map((tab) => (
            <button
              key={tab}
              onClick={() => setLoraSubTab(tab)}
              className={`flex items-center gap-1.5 px-4 py-1.5 text-xs font-semibold rounded-lg transition-all ${
                loraSubTab === tab
                  ? 'bg-violet-500/15 text-violet-400 border border-violet-500/25'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {tab === 'devices' ? <Radio className="w-3 h-3" /> : <Satellite className="w-3 h-3" />}
              {tab.charAt(0).toUpperCase() + tab.slice(1)}
              <span className="ml-1 text-[10px] font-mono opacity-70">
                {tab === 'devices' ? devices.length : gateways.length}
              </span>
            </button>
          ))}
        </div>
      )}

      {/* Online count badge (devices tab only) */}
      {loraSubTab === 'devices' && devices.length > 0 && (
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold text-muted-foreground uppercase tracking-widest">
            {devices.length} device{devices.length !== 1 ? 's' : ''}
          </span>
          <span className="h-1 w-1 rounded-full bg-border/60" />
          <span className={`flex items-center gap-1.5 text-xs font-medium px-2 py-0.5 rounded-full border ${
            onlineCount > 0
              ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-400'
              : 'bg-muted/20 border-border/40 text-muted-foreground'
          }`}>
            <span className={`inline-block w-1.5 h-1.5 rounded-full ${onlineCount > 0 ? 'bg-emerald-400 animate-pulse' : 'bg-muted-foreground/40'}`} />
            {onlineCount} online
          </span>
          <span className="text-[10px] text-muted-foreground/50 ml-1">
            · real-time via MQTT
          </span>
        </div>
      )}

      {/* Gateway management sub-tab */}
      {loraSubTab === 'gateways' && selectedApplication && (
        <GatewaySection
          gateways={gateways}
          loading={loading}
          onRename={onRenameGateway}
          onDelete={onDeleteGateway}
        />
      )}

      {/* Devices grid (devices sub-tab only) */}
      {loraSubTab === 'devices' && (
        !selectedApplication ? (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            className="flex flex-col items-center justify-center py-16 text-center"
          >
            <div className="text-4xl mb-3">🔌</div>
            <p className="text-sm text-muted-foreground">Select an application above to view its devices.</p>
          </motion.div>
        ) : loading ? (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {[1, 2, 3].map((i) => (
              <div key={i} className="h-52 bg-card/50 rounded-2xl border border-border/30 animate-pulse" />
            ))}
          </div>
        ) : devices.length === 0 ? (
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            className="flex flex-col items-center justify-center py-16 text-center"
          >
            <div className="text-4xl mb-3">📭</div>
            <h3 className="text-sm font-semibold mb-1">No devices found</h3>
            <p className="text-sm text-muted-foreground mb-4 max-w-xs">
              Sync to pull existing devices from TTN, or register a new one.
            </p>
            <div className="flex gap-2">
              <button
                onClick={onSync}
                disabled={syncLoading}
                className="flex items-center gap-2 px-4 py-2 text-sm font-medium bg-violet-500/10 text-violet-400 border border-violet-500/20 rounded-xl hover:bg-violet-500/20 transition-all"
              >
                <RefreshCw className={`w-4 h-4 ${syncLoading ? 'animate-spin' : ''}`} />
                Sync Now
              </button>
              <button
                onClick={onCreateDevice}
                className="flex items-center gap-2 px-4 py-2 text-sm font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 rounded-xl hover:bg-emerald-500/20 transition-all"
              >
                <Plus className="w-4 h-4" />
                New Device
              </button>
            </div>
          </motion.div>
        ) : (
          <motion.div
            className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4"
            initial="hidden"
            animate="visible"
            variants={{ hidden: { opacity: 0 }, visible: { opacity: 1, transition: { staggerChildren: 0.06 } } }}
          >
            <AnimatePresence>
              {devices.map((device) => (
                <motion.div
                  key={device._id}
                  variants={{ hidden: { opacity: 0, y: 24, scale: 0.96 }, visible: { opacity: 1, y: 0, scale: 1 } }}
                  exit={{ opacity: 0, y: -10, scale: 0.97 }}
                  transition={{ duration: 0.4, ease: [0.16, 1, 0.3, 1] }}
                >
                  <LoRaWANCard
                    device={device}
                    applicationId={selectedApplication._id}
                    onClick={() => onDeviceClick(device)}
                    gateways={gateways}
                    onDelete={onDeleteDevice ? () => onDeleteDevice(device) : undefined}
                  />
                </motion.div>
              ))}
            </AnimatePresence>
          </motion.div>
        )
      )}
    </div>
  );
}

// ─── SCADA device type ────────────────────────────────────────────────────────

type ScadaDevice = {
  _id: string; name: string; status?: string; macAddress?: string;
  ipAddress?: string; firmwareVersion?: string; lastSeen?: string;
  relayCount?: number; inputCount?: number;
};

const scadaIsOnline = (lastSeen?: string) =>
  !!lastSeen && Date.now() - new Date(lastSeen).getTime() < 90_000;

// ─── ESP32 Section ────────────────────────────────────────────────────────────

function HowToConnectGuide({ onAddEsp }: { onAddEsp: () => void }) {
  return (
    <div className="surface-card rounded-2xl border border-border/50 bg-card/50 overflow-hidden">
      <div className="p-5 border-b border-border/40 bg-cyan-500/5 flex items-center justify-between">
        <h3 className="font-semibold text-sm flex items-center gap-2">
          <Info className="h-4 w-4 text-cyan-400" />
          No ESP32 devices — here&apos;s how to connect one
        </h3>
        <button
          onClick={onAddEsp}
          className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-cyan-500/10 text-cyan-400 border border-cyan-500/20 rounded-lg hover:bg-cyan-500/20 transition-colors"
        >
          <Plus className="h-3 w-3" /> Add ESP32
        </button>
      </div>
      <div className="p-5 grid sm:grid-cols-3 gap-4">
        {[
          {
            step: '1', icon: <Cpu className="h-5 w-5" />, title: 'Flash Firmware',
            desc: 'Flash esp32/scada_device.ino to your ESP32 using Arduino IDE. Install PubSubClient + ArduinoJson libraries first.',
          },
          {
            step: '2', icon: <Wifi className="h-5 w-5" />, title: 'Connect to Hotspot',
            desc: 'ESP32 broadcasts "SpaceIoT_Setup". Its password is different for every unit: read it in the Serial Monitor (115200 baud) at power-up.',
          },
          {
            step: '3', icon: <Server className="h-5 w-5" />, title: 'Configure & Connect',
            desc: 'Open 192.168.10.1, select your WiFi, enter its password and the code from Add ESP32, then save. The Backend URL is already filled in.',
          },
        ].map(s => (
          <div key={s.step} className="flex gap-3">
            <div className="shrink-0 w-7 h-7 rounded-full bg-cyan-500/10 border border-cyan-500/25 flex items-center justify-center text-xs font-bold text-cyan-400">
              {s.step}
            </div>
            <div>
              <div className="flex items-center gap-1.5 mb-1 text-sm font-semibold text-foreground">
                {s.icon} {s.title}
              </div>
              <p className="text-xs text-muted-foreground leading-relaxed">{s.desc}</p>
            </div>
          </div>
        ))}
      </div>
      <div className="px-5 pb-5 text-xs text-muted-foreground/70 border-t border-border/30 pt-4">
        After saving, the device restarts, connects to your network, auto-registers with the backend, and appears here automatically.
      </div>
    </div>
  );
}

function ESP32Section({
  devices, loading, onRefresh, onAddEsp, onChangeWifi, onReboot, onDelete,
}: {
  devices: ScadaDevice[];
  loading: boolean;
  onRefresh: () => void;
  onAddEsp: () => void;
  onChangeWifi: (d: ScadaDevice) => void;
  onReboot: (d: ScadaDevice) => void;
  onDelete?: (d: ScadaDevice) => void;
}) {
  const onlineCount = devices.filter(d => scadaIsOnline(d.lastSeen)).length;

  return (
    <div className="space-y-4">
      {/* Controls row */}
      <div className="flex items-center gap-3 flex-wrap">
        {devices.length > 0 && (
          <span className="px-2.5 py-1 text-xs font-semibold rounded-full bg-cyan-500/10 text-cyan-400 border border-cyan-500/20">
            {onlineCount}/{devices.length} online
          </span>
        )}
        <button
          onClick={onAddEsp}
          className="ml-auto flex items-center gap-2 px-4 py-2 text-sm font-medium bg-cyan-500/10 text-cyan-400 border border-cyan-500/25 rounded-xl hover:bg-cyan-500/20 transition-all"
        >
          <Plus className="w-4 h-4" />
          Add ESP32
        </button>
        <button
          onClick={onRefresh}
          disabled={loading}
          className="p-2 rounded-xl border border-border/40 hover:bg-muted/50 transition-colors text-muted-foreground hover:text-foreground disabled:opacity-50"
          title="Refresh"
        >
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {/* Content */}
      {loading ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {[1, 2, 3].map(i => (
            <div key={i} className="h-52 bg-card/50 rounded-2xl border border-border/30 animate-pulse" />
          ))}
        </div>
      ) : devices.length === 0 ? (
        <HowToConnectGuide onAddEsp={onAddEsp} />
      ) : (
        <motion.div
          className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4"
          initial="hidden"
          animate="visible"
          variants={{ hidden: { opacity: 0 }, visible: { opacity: 1, transition: { staggerChildren: 0.06 } } }}
        >
          <AnimatePresence>
            {devices.map(device => (
              <motion.div
                key={device._id}
                variants={{ hidden: { opacity: 0, y: 20, scale: 0.96 }, visible: { opacity: 1, y: 0, scale: 1 } }}
                exit={{ opacity: 0, y: -10, scale: 0.97 }}
                transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
              >
                <ScadaDeviceCard
                  device={device}
                  onChangeWifi={onChangeWifi}
                  onReboot={onReboot}
                  onDelete={onDelete}
                />
              </motion.div>
            ))}
          </AnimatePresence>
        </motion.div>
      )}
    </div>
  );
}

// ─── Add ESP32 Wizard ─────────────────────────────────────────────────────────

function AddEspWizard({
  open, onClose, onDeviceAdded, knownDeviceIds,
}: {
  open: boolean;
  onClose: () => void;
  onDeviceAdded: () => void;
  knownDeviceIds: string[];
}) {
  const [step, setStep] = useState(0);
  const [pairCode, setPairCode] = useState('');
  const [countdown, setCountdown] = useState(600);
  const [polling, setPolling] = useState(false);
  const [foundDevice, setFoundDevice] = useState<ScadaDevice | null>(null);
  const [deviceName, setDeviceName] = useState('');
  const [saving, setSaving] = useState(false);
  // Claim-existing mode
  const [claimMode, setClaimMode] = useState(false);
  const [claimMac, setClaimMac] = useState('');
  const [claiming, setClaiming] = useState(false);
  const [claimError, setClaimError] = useState('');
  const pollRef = React.useRef<ReturnType<typeof setInterval> | null>(null);
  // Snapshot of known IDs taken when wizard opens — stable for the whole session
  const knownIdsRef = React.useRef<string[]>([]);

  // Reset on open
  useEffect(() => {
    if (!open) return;
    knownIdsRef.current = knownDeviceIds; // snapshot current list
    setStep(0);
    setPairCode('');
    setCountdown(600);
    setPolling(false);
    setFoundDevice(null);
    setDeviceName('');
    setSaving(false);
    setClaimMode(false);
    setClaimMac('');
    setClaimError('');
    // Generate pair code
    apiFetch(API_ENDPOINTS.DEVICE_PAIR_GENERATE, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    })
      .then(r => r.json())
      .then(data => { if (data.code) { setPairCode(data.code); setCountdown(data.expiresIn ?? 600); } })
      .catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Countdown timer on step 0
  useEffect(() => {
    if (!open || step !== 0 || !pairCode) return;
    const t = setInterval(() => setCountdown(c => Math.max(0, c - 1)), 1000);
    return () => clearInterval(t);
  }, [open, step, pairCode]);

  // Polling on step 3
  useEffect(() => {
    if (step !== 3) { if (pollRef.current) clearInterval(pollRef.current); return; }
    setPolling(true);
    const start = Date.now();
    pollRef.current = setInterval(() => {
      if (Date.now() - start > 5 * 60 * 1000) { clearInterval(pollRef.current!); setPolling(false); return; }
      apiFetch(API_ENDPOINTS.DEVICES)
        .then(r => r.json())
        .then((data: ScadaDevice[]) => {
          if (!Array.isArray(data)) return;
          const scada = data.filter(d => d.macAddress);
          const newDevice = scada.find(d => !knownIdsRef.current.includes(d._id));
          if (newDevice) {
            clearInterval(pollRef.current!);
            setFoundDevice(newDevice);
            setDeviceName(newDevice.name);
            setStep(4);
          }
        })
        .catch(() => {});
    }, 3000);
    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  const handleClaim = async () => {
    if (!claimMac.trim() || !pairCode) return;
    setClaiming(true);
    setClaimError('');
    try {
      const val = claimMac.trim();
      // Devices are claimed by hardware MAC only (claiming by name was removed for security).
      if (!/^[0-9a-f]{12}$/i.test(val.replace(/[:\-.\s]/g, ''))) {
        setClaimError("Enter the device's full MAC address, e.g. A4:CF:12:34:56:78.");
        return;
      }
      const body = { mac: val, pairCode };
      const res = await apiFetch(API_ENDPOINTS.DEVICE_CLAIM, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) { setClaimError(data.error ?? 'Failed to claim device'); return; }
      setFoundDevice(data as ScadaDevice);
      setDeviceName(data.name);
      setStep(4);
      setClaimMode(false);
    } catch {
      setClaimError('Network error. Try again.');
    } finally {
      setClaiming(false);
    }
  };

  const handleSaveName = async () => {
    if (!foundDevice) return;
    setSaving(true);
    try {
      await apiFetch(API_ENDPOINTS.DEVICE_DETAIL(foundDevice._id), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: deviceName.trim() || foundDevice.name }),
      });
    } finally {
      setSaving(false);
      onDeviceAdded();
    }
  };

  const mins = String(Math.floor(countdown / 60)).padStart(2, '0');
  const secs = String(countdown % 60).padStart(2, '0');

  if (!open) return null;

  return (
    <AnimatePresence>
      <motion.div
        className="fixed inset-0 z-50 flex items-center justify-center p-4"
        initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
      >
        <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={onClose} />
        <motion.div
          className="relative bg-card border border-border/60 rounded-2xl w-full max-w-md shadow-2xl overflow-hidden"
          initial={{ scale: 0.96, y: 12 }} animate={{ scale: 1, y: 0 }} exit={{ scale: 0.96, y: 12 }}
        >
          <div className="h-px bg-gradient-to-r from-cyan-400 via-sky-500 to-cyan-400" />

          {/* Header */}
          <div className="px-6 pt-5 pb-4 flex items-center justify-between border-b border-border/40">
            <div className="flex items-center gap-3">
              <div className="p-2 rounded-xl bg-cyan-500/10 border border-cyan-500/20">
                <Cpu className="w-4 h-4 text-cyan-400" />
              </div>
              <div>
                <h2 className="text-sm font-bold">Add ESP32 Device</h2>
                <p className="text-[11px] text-muted-foreground mt-0.5">
                  Step {Math.min(step + 1, 5)} of 5
                </p>
              </div>
            </div>
            <button onClick={onClose} className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted transition-colors">
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Step progress bar */}
          <div className="px-6 pt-3">
            <div className="flex gap-1">
              {[0,1,2,3,4].map(i => (
                <div key={i} className={`h-1 flex-1 rounded-full transition-colors duration-300 ${i <= step ? 'bg-cyan-500' : 'bg-muted/60'}`} />
              ))}
            </div>
          </div>

          {/* Body */}
          <div className="px-6 py-5">
            {/* Step 0 — Pair code */}
            {step === 0 && (
              <div className="space-y-4">
                <p className="text-sm text-muted-foreground">
                  A one-time code has been generated for your account. Enter this code in the ESP32 portal to link the device to your account.
                </p>
                <div className="flex flex-col items-center gap-2 py-3">
                  <div className="font-mono text-4xl font-bold tracking-[0.3em] text-cyan-400 bg-cyan-500/10 border border-cyan-500/20 rounded-2xl px-8 py-4">
                    {pairCode || <Loader2 className="w-6 h-6 animate-spin" />}
                  </div>
                  <p className={`text-xs font-mono ${countdown < 60 ? 'text-red-400' : 'text-muted-foreground'}`}>
                    Expires in {mins}:{secs}
                  </p>
                </div>
                <div className="rounded-xl bg-muted/40 border border-border/40 px-4 py-3 text-xs text-muted-foreground leading-relaxed">
                  Keep this tab open. You will enter this code in the ESP32 portal (step 3).
                </div>

                {/* Claim existing device */}
                <button
                  onClick={() => setClaimMode(v => !v)}
                  className="w-full text-xs text-muted-foreground/50 hover:text-muted-foreground underline underline-offset-2 transition-colors"
                >
                  {claimMode ? '↑ Hide' : 'Device already connected to WiFi but not showing?'}
                </button>
                {claimMode && (
                  <div className="space-y-3 pt-1 border-t border-border/40">
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      Enter the device&apos;s full MAC address (from your router&apos;s device list or the ESP32 setup page). Only devices that are not yet owned can be claimed.
                    </p>
                    <input
                      className="w-full px-3 py-2 text-sm font-mono bg-background/60 border border-border/50 rounded-xl focus:border-cyan-500/40 focus:ring-1 focus:ring-cyan-500/20 outline-none transition-colors"
                      placeholder="A4:CF:12:34:56:78"
                      value={claimMac}
                      onChange={e => { setClaimMac(e.target.value); setClaimError(''); }}
                    />
                    {claimError && (
                      <p className="text-xs text-red-400 flex items-center gap-1.5">
                        <AlertCircle className="w-3.5 h-3.5 shrink-0" />{claimError}
                      </p>
                    )}
                    <button
                      onClick={handleClaim}
                      disabled={claiming || !claimMac.trim() || !pairCode}
                      className="w-full flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold bg-cyan-500/10 text-cyan-400 border border-cyan-500/25 rounded-xl hover:bg-cyan-500/20 transition-all disabled:opacity-50"
                    >
                      {claiming ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
                      Claim Device
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Step 1 — Connect hotspot */}
            {step === 1 && (
              <div className="space-y-4">
                <div className="flex gap-3 items-start">
                  <div className="shrink-0 w-9 h-9 rounded-xl bg-sky-500/10 border border-sky-500/25 flex items-center justify-center">
                    <Wifi className="w-4 h-4 text-sky-400" />
                  </div>
                  <div>
                    <p className="text-sm font-semibold mb-1">Connect to ESP32 Hotspot</p>
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      Power on your ESP32. It will create a WiFi hotspot. Connect your phone or laptop to it.
                    </p>
                  </div>
                </div>
                <div className="rounded-xl bg-muted/40 border border-border/40 px-4 py-3 space-y-1.5 text-xs">
                  <div className="flex justify-between"><span className="text-muted-foreground">Network name</span><span className="font-mono font-semibold">SpaceIoT_Setup</span></div>
                  <div className="flex justify-between"><span className="text-muted-foreground">Password</span><span className="font-semibold">On the unit label or Serial Monitor</span></div>
                  <p className="text-muted-foreground leading-relaxed">Every unit has its own password. The Serial Monitor (115200 baud) shows it at power-up.</p>
                </div>
              </div>
            )}

            {/* Step 2 — Open portal */}
            {step === 2 && (
              <div className="space-y-4">
                <div className="flex gap-3 items-start">
                  <div className="shrink-0 w-9 h-9 rounded-xl bg-violet-500/10 border border-violet-500/25 flex items-center justify-center">
                    <Server className="w-4 h-4 text-violet-400" />
                  </div>
                  <div>
                    <p className="text-sm font-semibold mb-1">Open the Setup Portal</p>
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      While connected to the ESP32 hotspot, open your browser and go to:
                    </p>
                  </div>
                </div>
                <div className="text-center">
                  <span className="font-mono text-lg font-bold text-cyan-400 bg-cyan-500/10 border border-cyan-500/20 rounded-xl px-5 py-2.5 inline-block">
                    192.168.10.1
                  </span>
                </div>
                <p className="text-xs text-muted-foreground text-center leading-relaxed">
                  Select your WiFi network, enter the password, and enter your Device Owner Code (<span className="font-mono font-semibold text-cyan-400">{pairCode}</span>). Then tap Save.
                </p>
              </div>
            )}

            {/* Step 3 — Waiting */}
            {step === 3 && (
              <div className="space-y-4 text-center py-2">
                {polling ? (
                  <>
                    <div className="flex justify-center">
                      <div className="w-14 h-14 rounded-full bg-cyan-500/10 border border-cyan-500/20 flex items-center justify-center">
                        <Loader2 className="w-6 h-6 text-cyan-400 animate-spin" />
                      </div>
                    </div>
                    <p className="text-sm font-semibold">Waiting for device…</p>
                    <p className="text-xs text-muted-foreground">
                      The ESP32 is restarting and connecting to your WiFi. This usually takes 20–40 seconds.
                    </p>
                  </>
                ) : (
                  <p className="text-sm text-muted-foreground">Timed out. Close and try again.</p>
                )}
              </div>
            )}

            {/* Step 4 — Name device */}
            {step === 4 && foundDevice && (
              <div className="space-y-4">
                <div className="flex gap-3 items-center">
                  <div className="w-9 h-9 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center shrink-0">
                    <Check className="w-4 h-4 text-emerald-400" />
                  </div>
                  <div>
                    <p className="text-sm font-semibold">Device Connected!</p>
                    <p className="text-[11px] text-muted-foreground font-mono">{foundDevice.macAddress} · {foundDevice.ipAddress}</p>
                  </div>
                </div>
                <div>
                  <label className="block text-[11px] font-semibold uppercase tracking-widest text-muted-foreground mb-1.5">
                    Device Name
                  </label>
                  <input
                    className="w-full px-3 py-2 text-sm bg-background/60 border border-border/50 rounded-xl focus:border-cyan-500/40 focus:ring-1 focus:ring-cyan-500/20 outline-none transition-colors"
                    value={deviceName}
                    onChange={e => setDeviceName(e.target.value)}
                    placeholder="Enter a name for this device"
                  />
                </div>
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="px-6 pb-5 pt-1 border-t border-border/40 flex gap-2.5">
            <button
              onClick={onClose}
              className="flex-1 px-4 py-2.5 text-sm rounded-xl border border-border/50 hover:bg-muted transition-colors"
            >
              Cancel
            </button>
            {step < 3 && (
              <button
                onClick={() => setStep(s => s + 1)}
                disabled={step === 0 && !pairCode}
                className="flex-1 px-4 py-2.5 text-sm font-semibold bg-cyan-500/10 text-cyan-400 border border-cyan-500/25 rounded-xl hover:bg-cyan-500/20 transition-all disabled:opacity-50"
              >
                {step === 0 ? "I've copied the code →" : step === 1 ? "Connected →" : "Portal is open →"}
              </button>
            )}
            {step === 4 && (
              <button
                onClick={handleSaveName}
                disabled={saving}
                className="flex-1 flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold bg-cyan-500/10 text-cyan-400 border border-cyan-500/25 rounded-xl hover:bg-cyan-500/20 transition-all disabled:opacity-50"
              >
                {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
                Done
              </button>
            )}
          </div>
        </motion.div>
      </motion.div>
    </AnimatePresence>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function DevicesPage() {
  const dispatch = useDispatch<AppDispatch>();
  const router = useRouter();
  const { devices, stats, loading } = useSelector((s: RootState) => s.networkDevices);
  const {
    applications, selectedApplication, devices: ttnDevices, gateways: ttnGateways,
    loading: ttnLoading, syncLoading, error: ttnError, success: ttnSuccess,
  } = useSelector((s: RootState) => s.ttn);
  const manifoldsState = useSelector((s: RootState) => s.manifolds);
  const manifolds = manifoldsState.manifolds ?? [];

  const roleAccess = useRole();
  const { canAccessSubpage, canAccessModule, hasPermission, role } = roleAccess;
  // 4G controllers have their own tab (scada.controllers module); the others are Devices modules.
  const visibleProtocols = STAT_META.filter(s => (s.key === 'controllers' ? canAccessModule('scada.controllers') : canAccessSubpage('devices', s.key)));
  const [activeTab, setActiveTab] = useState<DevicesTab>(() => visibleProtocols[0]?.protocol ?? 'lorawan');
  const [modalOpen, setModalOpen] = useState(false);
  const [modalProtocol, setModalProtocol] = useState<NetworkProtocol | null>(null);
  const [editDevice, setEditDevice] = useState<NetworkDevice | null>(null);
  // One delete confirmation for every device kind (lib/deviceHub.ts deletePolicy).
  const [pendingDelete, setPendingDelete] = useState<DeleteRequest | null>(null);
  // One "Add Device" chooser; it opens the existing flow of the chosen category.
  const [chooserOpen, setChooserOpen] = useState(false);
  const [controllerFormOpen, setControllerFormOpen] = useState(false);
  const [groundSitesOpen, setGroundSitesOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(t);
  }, [notice]);
  // Create LoRaWAN device modal
  const [createDeviceOpen, setCreateDeviceOpen] = useState(false);
  // Export modal
  const [exportModalOpen, setExportModalOpen] = useState(false);

  // ── SCADA / ESP32 devices ─────────────────────────────────────────────────
  const [scadaDevices, setScadaDevices] = useState<ScadaDevice[]>([]);
  const [scadaLoading, setScadaLoading] = useState(true);
  const [addEspModalOpen, setAddEspModalOpen] = useState(false);

  const fetchScadaDevices = useCallback(() => {
    if (!getAccessToken()) return;
    apiFetch(API_ENDPOINTS.DEVICES)
      .then(r => r.json())
      .then(data => {
        const scada = Array.isArray(data) ? data.filter((d: ScadaDevice) => d.macAddress) : [];
        setScadaDevices(scada);
      })
      .catch(() => {})
      .finally(() => setScadaLoading(false));
  }, []);

  useEffect(() => {
    setScadaLoading(true);
    fetchScadaDevices();
    // Poll every 30s to keep online status fresh
    const interval = setInterval(fetchScadaDevices, 30_000);
    return () => clearInterval(interval);
  }, [fetchScadaDevices]);

  // ── Change WiFi modal state ───────────────────────────────────────────────
  const [changeWifiOpen, setChangeWifiOpen] = useState(false);
  const [wifiChangeTarget, setWifiChangeTarget] = useState<ScadaDevice | null>(null);

  const handleChangeWifi = (device: ScadaDevice) => {
    setWifiChangeTarget(device);
    setChangeWifiOpen(true);
  };

  const handleScadaReboot = async (device: ScadaDevice) => {
    await apiFetch(API_ENDPOINTS.DEVICE_CONTROL(device._id), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cmd: 'reboot' }),
    });
  };

  // ── Real-time Socket.io TTN connection ────────────────────────────────────
  useSocketTTN(selectedApplication?.applicationId);

  const loadData = useCallback(() => {
    dispatch(fetchNetworkDeviceStats());
    dispatch(fetchNetworkDevices());
    dispatch(fetchTTNApplications());
    dispatch(fetchManifolds({}));
  }, [dispatch]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Fetch TTN devices + gateways when LoRaWAN tab is active and app is selected
  useEffect(() => {
    if (activeTab === 'lorawan' && selectedApplication) {
      dispatch(fetchTTNDevices(selectedApplication.applicationId));
      dispatch(fetchTTNGateways(selectedApplication.applicationId));
    }
  }, [activeTab, selectedApplication, dispatch]);

  // Auto-select first application when available
  useEffect(() => {
    if (applications.length > 0 && !selectedApplication) {
      dispatch(setSelectedApplication(applications[0]));
    }
  }, [applications, selectedApplication, dispatch]);

  // Auto-dismiss success/error messages
  useEffect(() => {
    if (ttnSuccess) {
      const t = setTimeout(() => dispatch(clearSuccess()), 4000);
      return () => clearTimeout(t);
    }
  }, [ttnSuccess, dispatch]);

  useEffect(() => {
    if (ttnError && createDeviceOpen) {
      // Keep error shown while modal is open
    } else if (ttnError) {
      const t = setTimeout(() => dispatch(clearError()), 6000);
      return () => clearTimeout(t);
    }
  }, [ttnError, createDeviceOpen, dispatch]);

  const handleAdd = (protocol?: NetworkProtocol) => {
    setEditDevice(null);
    setModalProtocol(protocol ?? null);
    setModalOpen(true);
  };

  const handleEdit = (device: NetworkDevice) => {
    setEditDevice(device);
    setModalProtocol(device.protocol);
    setModalOpen(true);
  };

  const askDelete = (kind: Parameters<typeof deletePolicy>[0], title: string, name: string, run: () => Promise<string | null>) => {
    const p = deletePolicy(kind, role);
    if (!p.allowed) return;
    setPendingDelete({ title, name, consequence: p.consequence, confirmLabel: p.confirmLabel, run });
  };

  const handleDelete = (device: NetworkDevice) => askDelete('network', 'Delete device', device.name, async () => {
    const r = await dispatch(deleteNetworkDevice(device._id));
    if (deleteNetworkDevice.rejected.match(r)) return String(r.payload ?? 'Failed to delete device');
    dispatch(fetchNetworkDeviceStats());
    setNotice(`"${device.name}" deleted.`);
    return null;
  });

  const handleDeleteController = (device: NetworkDevice) => askDelete('controller', 'Delete 4G controller', device.name, async () => {
    const r = await deleteControllerApi(device._id);
    // 404 = already deleted (e.g. by another admin): the goal is reached.
    if (!r.ok && r.status !== 404) return r.message;
    dispatch(fetchNetworkDevices());
    dispatch(fetchNetworkDeviceStats());
    setNotice(`Controller "${device.name}" deleted.`);
    return null;
  });

  const handleDeleteEsp = (device: ScadaDevice) => askDelete('esp32', 'Delete ESP32 board', device.name, async () => {
    let res: Response;
    try { res = await apiFetch(API_ENDPOINTS.DEVICE_DETAIL(device._id), { method: 'DELETE' }); } catch { return 'The server could not be reached. Try again.'; }
    if (!res.ok && res.status !== 404) {
      let body: unknown = null;
      try { body = await res.json(); } catch { /* empty body */ }
      return apiErrorMessage(body, res.status === 403 ? 'You do not have permission to delete this device' : 'Failed to delete device');
    }
    setScadaDevices((list) => list.filter((d) => d._id !== device._id));
    fetchScadaDevices();
    setNotice(`"${device.name}" deleted.`);
    return null;
  });

  const handleDeleteTtnDevice = (device: TTNDevice) => {
    if (!selectedApplication) return;
    const applicationId = selectedApplication.applicationId;
    askDelete('lorawan', 'Delete LoRaWAN device', device.displayName || device.name || device.deviceId, async () => {
      const r = await dispatch(deleteTTNDevice({ applicationId, deviceId: device.deviceId }));
      if (deleteTTNDevice.rejected.match(r)) { dispatch(clearError()); return String(r.payload ?? 'Failed to delete device'); }
      return null;
    });
  };

  // Navigate to the manifold detail page when a LoRaWAN card is clicked
  const handleDeviceClick = (device: TTNDevice) => {
    const firstManifold = manifolds[0];
    if (!firstManifold) return;
    const params = new URLSearchParams();
    if (selectedApplication) params.set('ttnAppId', selectedApplication._id);
    params.set('ttnDeviceId', device._id);
    router.push(`/manifolds/${firstManifold._id}?${params.toString()}`);
  };

  // Create LoRaWAN device
  const handleCreateDevice = async (data: {
    applicationId: string;
    deviceId: string;
    name: string;
    description?: string;
    devEui: string;
    joinEui: string;
    appKey?: string;
    lorawanVersion: string;
    phyVersion: string;
  }) => {
    const result = await dispatch(createTTNDevice(data));
    if (createTTNDevice.fulfilled.match(result)) {
      setCreateDeviceOpen(false);
    }
  };

  // Rename gateway (local label only)
  const handleRenameGateway = async (gw: TTNGateway, name: string) => {
    if (!selectedApplication) return;
    await dispatch(updateTTNGateway({
      applicationId: selectedApplication.applicationId,
      gatewayId: gw.gatewayId,
      name,
    }));
  };

  // Remove a gateway from local tracking (it still exists on TTN).
  const handleDeleteGateway = (gw: TTNGateway) => {
    if (!selectedApplication) return;
    const applicationId = selectedApplication.applicationId;
    askDelete('gateway', 'Remove gateway', gw.name || gw.gatewayId, async () => {
      const r = await dispatch(deleteTTNGateway({ applicationId, gatewayId: gw.gatewayId }));
      if (deleteTTNGateway.rejected.match(r)) { dispatch(clearError()); return String(r.payload ?? 'Failed to remove gateway'); }
      return null;
    });
  };

  // ── Registration: one chooser → the existing flow of each category ──────────
  const ttnApps = applications.length > 0 ? applications.length : ttnLoading ? null : 0;
  const registerOptions = registrationOptions({
    role,
    hasPage: (p) => hasPermission(p as Parameters<typeof hasPermission>[0]),
    hasModule: canAccessModule,
    ttnApps,
  });
  const allowed = (kind: RegisterKind) => registerOptions.some((o) => o.kind === kind && o.available);
  const openRegister = (kind: RegisterKind) => {
    setChooserOpen(false);
    if (!allowed(kind)) return;
    switch (kind) {
      case 'wifi': case 'gsm': case 'bluetooth':
        setActiveTab(kind);
        handleAdd(kind);
        break;
      case 'lorawan':
        setActiveTab('lorawan');
        setCreateDeviceOpen(true);
        break;
      case 'esp32':
        setActiveTab('esp32');
        setAddEspModalOpen(true);
        break;
      case 'controller':
        setControllerFormOpen(true);
        break;
      case 'ground_site':
        setGroundSitesOpen(true);
        break;
      case 'manifold':
        router.push('/manifolds/create');
        break;
    }
  };
  const hasControllersTab = visibleProtocols.some((v) => v.key === 'controllers');
  const onControllerSaved = useCallback((message: string) => {
    setControllerFormOpen(false);
    setNotice(message);
    if (hasControllersTab) setActiveTab('controllers');
    dispatch(fetchNetworkDevices());
    dispatch(fetchNetworkDeviceStats());
  }, [dispatch, hasControllersTab]);
  const closeControllerForm = useCallback(() => setControllerFormOpen(false), []);

  // 4G controllers are NetworkDevices with protocol 'gsm': listed in their own tab only.
  const controllerDevices = useMemo(() => devices.filter(isControllerDevice), [devices]);

  // Displayed stats: LoRaWAN = TTN end devices, ESP32 = paired boards, GSM without controllers.
  const displayStats = stats
    ? {
      ...(stats as unknown as Record<string, number>),
      lorawan: ttnDevices.length,
      esp32: scadaDevices.length,
      gsm: Math.max(0, (stats.gsm ?? 0) - controllerDevices.length),
      controllers: controllerDevices.length,
    }
    : null;

  const tabDevices = useMemo(
    () => (activeTab === 'esp32' || activeTab === 'controllers' ? [] : devices.filter((d) => d.protocol === activeTab && !isControllerDevice(d))),
    [activeTab, devices],
  );

  return (
    <MainLayout>
      <div className="container mx-auto px-4 py-6 md:py-8 max-w-7xl space-y-6">

          {/* ── Global toast notifications ─────────────────────────────── */}
          <AnimatePresence>
            {notice && !ttnSuccess && (
              <motion.div
                role="status"
                className="fixed top-4 right-4 z-50 max-w-sm px-4 py-3 bg-emerald-500/15 border border-emerald-500/25 text-emerald-700 dark:text-emerald-300 rounded-xl text-sm font-medium shadow-xl"
                initial={{ opacity: 0, y: -10, scale: 0.97 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -10, scale: 0.97 }}
              >
                {notice}
              </motion.div>
            )}
            {ttnSuccess && (
              <motion.div
                className="fixed top-4 right-4 z-50 max-w-sm px-4 py-3 bg-emerald-500/15 border border-emerald-500/25 text-emerald-400 rounded-xl text-sm font-medium shadow-xl"
                initial={{ opacity: 0, y: -10, scale: 0.97 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -10, scale: 0.97 }}
              >
                {ttnSuccess}
              </motion.div>
            )}
          </AnimatePresence>

          {/* ── Header ────────────────────────────────────────────────── */}
          <motion.div
            className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4"
            initial={{ opacity: 0, y: -20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.4, ease: [0.16, 1, 0.3, 1] }}
          >
            <div>
              <div className="flex items-center gap-3 mb-1">
                <div className="relative">
                  <div className="absolute inset-0 bg-gradient-to-br from-brand-500 to-cyan-500 rounded-xl blur-lg opacity-40" />
                  <div className="relative p-2.5 bg-gradient-to-br from-brand-500/10 to-cyan-500/10 rounded-xl border border-brand-500/20">
                    <Network className="h-6 w-6 text-brand-600 dark:text-brand-400" />
                  </div>
                </div>
                <h1 className="text-2xl sm:text-3xl font-bold bg-clip-text text-transparent bg-gradient-to-r from-foreground via-foreground to-muted-foreground">
                  Network Devices
                </h1>
              </div>
              <p className="text-muted-foreground ml-[52px]">
                Register, monitor and remove LoRaWAN, Wi-Fi, Bluetooth, GSM, ESP32 and 4G devices in one place
              </p>
            </div>

            <button
              type="button"
              onClick={() => setChooserOpen(true)}
              aria-haspopup="dialog"
              className="flex items-center gap-2 px-5 py-2.5 text-sm font-medium bg-primary-gradient dark:bg-gradient-to-r dark:from-brand-500 dark:via-cyan-500 dark:to-brand-600 text-white rounded-xl hover:shadow-lg hover:shadow-brand-500/25 transition-all duration-200 whitespace-nowrap group"
            >
              <Plus className="w-4 h-4 transition-transform group-hover:rotate-90" />
              Add Device
            </button>
          </motion.div>

          {/* ── Stats bar / Tab navigation (unified) ──────────────────── */}
          <motion.div
            className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-5 gap-3"
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.1, duration: 0.4 }}
          >
            {visibleProtocols.map((s) => {
              const isActive = s.protocol !== undefined && s.protocol === activeTab;
              const isClickable = s.protocol !== undefined;
              return (
                <button
                  key={s.key}
                  onClick={isClickable ? () => setActiveTab(s.protocol!) : undefined}
                  className={`relative overflow-hidden bg-card/70 backdrop-blur-sm rounded-xl border px-4 py-3 flex flex-col items-center gap-1 transition-all duration-300 text-left ${
                    isClickable
                      ? 'cursor-pointer hover:-translate-y-0.5 hover:shadow-lg'
                      : 'cursor-default'
                  } ${
                    isActive
                      ? `border-transparent shadow-lg ring-1 ${s.accentRing}`
                      : 'border-border/50 hover:border-brand-500/30 hover:shadow-brand-500/10'
                  }`}
                >
                  {isActive && s.accentBg && (
                    <motion.div
                      className={`absolute inset-0 bg-gradient-to-br ${s.accentBg}`}
                      layoutId="activeStatTab"
                      transition={{ type: 'spring', bounce: 0.2, duration: 0.4 }}
                    />
                  )}
                  <div className={`relative z-10 ${s.color}`}>{s.icon}</div>
                  <div className={`relative z-10 text-2xl font-bold tabular-nums ${s.color}`}>
                    {displayStats ? (displayStats as Record<string, number>)[s.key] ?? 0 : '—'}
                  </div>
                  <div className="relative z-10 text-xs text-muted-foreground">{s.label}</div>
                  {isClickable && isActive && (
                    <div className="relative z-10 mt-0.5 w-4 h-0.5 rounded-full bg-current opacity-60" />
                  )}
                </button>
              );
            })}
          </motion.div>

          {/* ── Tab content ───────────────────────────────────────────── */}
          <AnimatePresence mode="wait">
            <motion.div
              key={activeTab}
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              transition={{ duration: 0.2, ease: 'easeOut' }}
            >
              {activeTab === 'lorawan' ? (
                <LoRaWANSection
                  applications={applications}
                  selectedApplication={selectedApplication}
                  devices={ttnDevices}
                  gateways={ttnGateways}
                  loading={ttnLoading}
                  syncLoading={syncLoading}
                  onSelectApp={(app) => dispatch(setSelectedApplication(app))}
                  onSync={() => selectedApplication && dispatch(syncTTNDevices({ applicationId: selectedApplication.applicationId }))}
                  onDeviceClick={handleDeviceClick}
                  onCreateDevice={() => setCreateDeviceOpen(true)}
                  onExport={() => setExportModalOpen(true)}
                  onRenameGateway={handleRenameGateway}
                  onDeleteGateway={handleDeleteGateway}
                  onDeleteDevice={handleDeleteTtnDevice}
                />
              ) : activeTab === 'esp32' ? (
                <ESP32Section
                  devices={scadaDevices}
                  loading={scadaLoading}
                  onRefresh={() => { setScadaLoading(true); fetchScadaDevices(); }}
                  onAddEsp={() => setAddEspModalOpen(true)}
                  onChangeWifi={handleChangeWifi}
                  onReboot={handleScadaReboot}
                  onDelete={handleDeleteEsp}
                />
              ) : activeTab === 'controllers' ? (
                <ControllerDeviceSection
                  devices={controllerDevices}
                  loading={loading}
                  canRegister={allowed('controller')}
                  canDelete={deletePolicy('controller', role).allowed}
                  onAdd={() => openRegister('controller')}
                  onDelete={handleDeleteController}
                />
              ) : (
                <DeviceSection
                  protocol={activeTab as NetworkProtocol}
                  devices={tabDevices}
                  loading={loading}
                  onAdd={() => handleAdd(activeTab as NetworkProtocol)}
                  onEdit={handleEdit}
                  onDelete={handleDelete}
                />
              )}
            </motion.div>
          </AnimatePresence>
        </div>

      {/* ── Add ESP32 Setup Wizard ────────────────────────────────────────── */}
      <AddEspWizard
        open={addEspModalOpen}
        onClose={() => setAddEspModalOpen(false)}
        onDeviceAdded={() => { setAddEspModalOpen(false); fetchScadaDevices(); }}
        knownDeviceIds={scadaDevices.map(d => d._id)}
      />

      {/* ── Change WiFi Modal ────────────────────────────────────────────── */}
      <ChangeWifiModal
        device={wifiChangeTarget}
        open={changeWifiOpen}
        onClose={() => { setChangeWifiOpen(false); setWifiChangeTarget(null); }}
      />

      {/* ── Create LoRaWAN Device Modal ───────────────────────────────────── */}
      <CreateDeviceModal
        open={createDeviceOpen}
        applicationId={selectedApplication?.applicationId ?? ''}
        ttnRegion={selectedApplication?.ttnRegion ?? 'eu1'}
        loading={ttnLoading}
        error={createDeviceOpen ? (ttnError ?? null) : null}
        onClose={() => { setCreateDeviceOpen(false); dispatch(clearError()); }}
        onSubmit={handleCreateDevice}
      />

      {/* ── Export Modal ──────────────────────────────────────────────────── */}
      <ExportModal
        open={exportModalOpen}
        application={selectedApplication}
        devices={ttnDevices}
        onClose={() => setExportModalOpen(false)}
      />

      {/* ── Add / Edit Device Modal ───────────────────────────────────────── */}
      <AddDeviceModal
        open={modalOpen}
        initialProtocol={modalProtocol}
        device={editDevice}
        onClose={() => { setModalOpen(false); setEditDevice(null); }}
        onSuccess={(device) => {
          setActiveTab(device.protocol);
          dispatch(fetchNetworkDeviceStats());
          dispatch(fetchNetworkDevices());
        }}
      />

      {/* ── Add Device chooser (the one registration entry point) ───────────── */}
      {chooserOpen && (
        <RegisterDeviceDialog options={registerOptions} onPick={openRegister} onClose={() => setChooserOpen(false)} />
      )}

      {/* ── 4G controller registration (same form as /scada/controllers) ─────── */}
      {controllerFormOpen && allowed('controller') && (
        <RegisterControllerModal onClose={closeControllerForm} onSaved={onControllerSaved} />
      )}

      {/* ── Groundwater sites (register / edit / delete; site-manager roles) ─── */}
      {allowed('ground_site') && (
        <GroundSitesManagerDialog
          open={groundSitesOpen}
          role={role}
          canCalibrate={canCalibrateGroundSite(roleAccess)}
          onClose={() => setGroundSitesOpen(false)}
          onChanged={() => setNotice('Groundwater sites updated.')}
        />
      )}

      {/* ── Delete confirmation (every device kind) ───────────────────────── */}
      {pendingDelete && (
        <ConfirmDeleteDialog request={pendingDelete} onDone={() => setPendingDelete(null)} onCancel={() => setPendingDelete(null)} />
      )}
    </MainLayout>
  );
}
