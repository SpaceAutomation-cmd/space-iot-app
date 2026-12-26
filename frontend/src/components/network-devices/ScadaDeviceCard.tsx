'use client';

import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { motion, AnimatePresence } from 'framer-motion';
import { Cpu, Wifi, RotateCcw, ExternalLink, X, Loader2, AlertCircle, Eye, EyeOff, Trash2 } from 'lucide-react';
import { CardShell, RSSIBar, KvRow } from './DeviceShared';
import { API_ENDPOINTS } from '@/lib/config';
import { apiFetch } from '@/lib/apiFetch';
import { createAuthenticatedSocket } from '@/lib/socket';
import { useCanControlEquipment } from '@/hooks/useCanControlEquipment';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ScadaDevice {
  _id: string;
  name: string;
  status?: string;
  macAddress?: string;
  ipAddress?: string;
  firmwareVersion?: string;
  lastSeen?: string;
  relayCount?: number;
  inputCount?: number;
}

interface Props {
  device: ScadaDevice;
  onChangeWifi: (device: ScadaDevice) => void;
  onReboot: (device: ScadaDevice) => void;
  /** Opens the delete confirmation (omitted = no delete action). */
  onDelete?: (device: ScadaDevice) => void;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const isDeviceOnline = (lastSeen?: string) =>
  !!lastSeen && Date.now() - new Date(lastSeen).getTime() < 90_000;

// ─── ScadaDeviceCard ─────────────────────────────────────────────────────────

export function ScadaDeviceCard({ device, onChangeWifi, onReboot, onDelete }: Props) {
  const router = useRouter();
  const canControl = useCanControlEquipment();   // WiFi change and reboot are device commands
  const [liveRssi, setLiveRssi] = useState<number | undefined>();

  const online = isDeviceOnline(device.lastSeen);

  // Subscribe to live device data via Socket.io
  useEffect(() => {
    const socket = createAuthenticatedSocket();
    socket.on('connect', () => {
      socket.emit('joinDevice', device._id);
    });
    socket.on('deviceData', (payload: { deviceId: string; rssi?: number }) => {
      if (payload.deviceId === device._id && payload.rssi !== undefined) {
        setLiveRssi(payload.rssi);
      }
    });
    return () => {
      socket.disconnect();
    };
  }, [device._id]);

  return (
    <CardShell
      accentClass="from-cyan-400 to-cyan-500"
      glowClass="hover:shadow-cyan-500/10"
      iconBgClass="bg-cyan-500/10 border-cyan-500/20"
      icon={<Cpu className="w-4 h-4 text-cyan-400" />}
      protocolLabel="ESP32"
      name={device.name}
      subtitle={device.macAddress ?? device.ipAddress ?? 'SCADA Device'}
      status={online ? 'online' : 'offline'}
      lastSeen={device.lastSeen}
      onEdit={() => router.push(`/devices/${device._id}`)}
      onDelete={() => onDelete?.(device)}
      menuItems={[
        {
          label: 'View Details',
          icon: <ExternalLink className="w-3.5 h-3.5 text-muted-foreground" />,
          onClick: () => router.push(`/devices/${device._id}`),
        },
        ...(canControl ? [
          {
            label: 'Change WiFi',
            icon: <Wifi className="w-3.5 h-3.5 text-muted-foreground" />,
            onClick: () => onChangeWifi(device),
          },
          {
            label: 'Reboot',
            icon: <RotateCcw className="w-3.5 h-3.5" />,
            onClick: () => onReboot(device),
          },
        ] : []),
        ...(onDelete ? [
          {
            label: 'Delete',
            icon: <Trash2 className="w-3.5 h-3.5" />,
            onClick: () => onDelete(device),
            destructive: true,
          },
        ] : []),
      ]}
    >
      {/* Live RSSI bar — hidden until first data arrives */}
      {liveRssi !== undefined && (
        <RSSIBar rssi={liveRssi} label="Wi-Fi Signal" />
      )}

      <KvRow label="MAC" value={device.macAddress ?? '—'} mono />
      <KvRow label="IP" value={device.ipAddress ?? '—'} mono />
      <KvRow
        label="Firmware"
        value={device.firmwareVersion ? `v${device.firmwareVersion}` : '—'}
      />
      <KvRow
        label="Relays / Inputs"
        value={`${device.relayCount ?? 8} / ${device.inputCount ?? 7}`}
      />

      {/* Quick action buttons */}
      <div className="flex gap-1.5 pt-2 border-t border-border/40 mt-0.5">
        <button
          onClick={() => router.push(`/devices/${device._id}`)}
          className="flex-1 flex items-center justify-center gap-1.5 text-xs py-1.5 rounded-lg bg-cyan-500/10 text-cyan-400 border border-cyan-500/20 hover:bg-cyan-500/20 transition-colors font-medium"
        >
          <ExternalLink className="w-3 h-3" />
          View
        </button>
        {canControl && <button
          onClick={() => onChangeWifi(device)}
          className="flex-1 flex items-center justify-center gap-1.5 text-xs py-1.5 rounded-lg bg-muted/40 border border-border/40 hover:bg-muted/60 transition-colors font-medium"
        >
          <Wifi className="w-3 h-3" />
          WiFi
        </button>}
        {canControl && <button
          onClick={() => onReboot(device)}
          className="flex-1 flex items-center justify-center gap-1.5 text-xs py-1.5 rounded-lg bg-muted/40 border border-border/40 hover:bg-red-500/10 hover:text-red-400 hover:border-red-500/20 transition-colors font-medium"
        >
          <RotateCcw className="w-3 h-3" />
          Reboot
        </button>}
      </div>
    </CardShell>
  );
}

// ─── ChangeWifiModal ──────────────────────────────────────────────────────────

interface ChangeWifiModalProps {
  device: ScadaDevice | null;
  open: boolean;
  onClose: () => void;
}

export function ChangeWifiModal({ device, open, onClose }: ChangeWifiModalProps) {
  const [ssid, setSsid] = useState('');
  const [pass, setPass] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);

  // Reset state when modal opens
  useEffect(() => {
    if (open) {
      setSsid('');
      setPass('');
      setShowPass(false);
      setConfirmed(false);
      setSending(false);
      setSent(false);
    }
  }, [open]);

  if (!device) return null;

  const handleSubmit = async () => {
    if (!confirmed) {
      setConfirmed(true);
      return;
    }
    setSending(true);
    try {
      await apiFetch(API_ENDPOINTS.DEVICE_CONTROL(device._id), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cmd: 'change_wifi', ssid: ssid.trim(), pass }),
      });
      setSent(true);
      setTimeout(onClose, 2000);
    } finally {
      setSending(false);
    }
  };

  const inputClass =
    'w-full px-3 py-2 text-sm bg-background/60 border border-border/50 rounded-xl focus:border-cyan-500/40 focus:ring-1 focus:ring-cyan-500/20 outline-none transition-colors';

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
            className="relative bg-card border border-border/60 rounded-2xl w-full max-w-sm shadow-2xl overflow-hidden"
            initial={{ scale: 0.96, y: 12 }}
            animate={{ scale: 1, y: 0 }}
            exit={{ scale: 0.96, y: 12 }}
          >
            <div className="h-px bg-gradient-to-r from-cyan-400 via-sky-500 to-cyan-400" />

            <div className="px-5 pt-5 pb-4 flex items-center justify-between border-b border-border/40">
              <div className="flex items-center gap-3">
                <div className="p-2 rounded-xl bg-cyan-500/10 border border-cyan-500/20">
                  <Wifi className="w-4 h-4 text-cyan-400" />
                </div>
                <div>
                  <h2 className="text-sm font-bold">Change WiFi</h2>
                  <p className="text-[11px] text-muted-foreground mt-0.5 truncate max-w-[160px]">
                    {device.name}
                  </p>
                </div>
              </div>
              <button
                onClick={onClose}
                className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="px-5 py-4 space-y-3">
              {sent ? (
                <div className="flex flex-col items-center py-4 gap-3 text-center">
                  <div className="w-10 h-10 rounded-full bg-green-500/10 border border-green-500/20 flex items-center justify-center">
                    <Wifi className="w-5 h-5 text-green-400" />
                  </div>
                  <p className="text-sm font-semibold text-green-400">Command sent!</p>
                  <p className="text-xs text-muted-foreground">
                    The device will restart and connect to the new network.
                  </p>
                </div>
              ) : (
                <>
                  {confirmed && (
                    <div className="flex items-start gap-2.5 px-3 py-2.5 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-400 text-xs">
                      <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                      <span>
                        The device will <strong>disconnect from its current WiFi</strong> and
                        restart. Make sure the new credentials are correct.
                      </span>
                    </div>
                  )}

                  <div>
                    <label className="block text-[11px] font-semibold uppercase tracking-widest text-muted-foreground mb-1.5">
                      New WiFi SSID
                    </label>
                    <input
                      className={inputClass}
                      placeholder="Network name"
                      value={ssid}
                      onChange={(e) => setSsid(e.target.value)}
                      disabled={sending}
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] font-semibold uppercase tracking-widest text-muted-foreground mb-1.5">
                      Password
                    </label>
                    <div className="relative">
                      <input
                        className={`${inputClass} pr-9`}
                        type={showPass ? 'text' : 'password'}
                        placeholder="WiFi password"
                        value={pass}
                        onChange={(e) => setPass(e.target.value)}
                        disabled={sending}
                      />
                      <button
                        type="button"
                        onClick={() => setShowPass((v) => !v)}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                      >
                        {showPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                  </div>
                </>
              )}
            </div>

            {!sent && (
              <div className="px-5 pb-5 flex gap-2.5 border-t border-border/40 pt-4">
                <button
                  onClick={onClose}
                  disabled={sending}
                  className="flex-1 px-4 py-2.5 text-sm rounded-xl border border-border/50 hover:bg-muted transition-colors disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  onClick={handleSubmit}
                  disabled={sending || !ssid.trim()}
                  className={`flex-1 flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold rounded-xl transition-all disabled:opacity-50 ${
                    confirmed
                      ? 'bg-amber-500/15 text-amber-400 border border-amber-500/25 hover:bg-amber-500/25'
                      : 'bg-cyan-500/10 text-cyan-400 border border-cyan-500/25 hover:bg-cyan-500/20'
                  }`}
                >
                  {sending ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : confirmed ? (
                    <AlertCircle className="w-4 h-4" />
                  ) : (
                    <Wifi className="w-4 h-4" />
                  )}
                  {confirmed ? 'Confirm & Send' : 'Send Command'}
                </button>
              </div>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
