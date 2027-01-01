'use client';

import { useState } from 'react';
import { API_ENDPOINTS } from '@/lib/config';
import { apiFetch } from '@/lib/apiFetch';
import type { ConsoleWidget } from '@/store/slices/consoleSlice';
import { useCanControlEquipment } from '@/hooks/useCanControlEquipment';
import { CONTROL_DENIED_HINT } from '@/lib/equipmentControl';
import { serverReason } from '@/lib/serverReason';
import { AllRelaysOnDialog } from '@/components/controls/ConfirmDialog';

interface Props {
  widget: ConsoleWidget;
  liveValue: unknown;
  isEditMode: boolean;
  onConfigOpen: (id: string) => void;
}

export function RelayGridWidget({ widget, liveValue, isEditMode }: Props) {
  const viewOnly = !useCanControlEquipment();   // non-control roles cannot operate equipment
  const cfg = widget as ConsoleWidget & {
    relayCount?: number;
    relayLabels?: string[];
    deviceId?: string;
  };

  const relayCount = cfg.relayCount ?? 8;
  const labels = cfg.relayLabels ?? [];
  const deviceId = cfg.onPress?.mqttDeviceId ?? cfg.deviceId ?? '';

  // Derive relay states from liveValue
  const liveRelays: boolean[] = (() => {
    if (Array.isArray(liveValue)) return liveValue as boolean[];
    if (liveValue && typeof liveValue === 'object' && 'relays' in liveValue) {
      return (liveValue as { relays: boolean[] }).relays;
    }
    return Array(relayCount).fill(false);
  })();

  const [localRelays, setLocalRelays] = useState<boolean[]>(Array(relayCount).fill(false));
  const [allOnOpen, setAllOnOpen] = useState(false);
  const relays = liveRelays.length >= relayCount ? liveRelays : localRelays;

  const sendControl = async (relay: number | 'all', state: boolean) => {
    if (isEditMode || viewOnly) return;
    if (!deviceId) throw new Error('No device is set for this widget.');
    const res = await apiFetch(API_ENDPOINTS.DEVICE_CONTROL(deviceId), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ relay, state }),
    });
    if (!res.ok) throw new Error(await serverReason(res, 'Command not sent'));
    if (relay === 'all') {
      setLocalRelays(Array(relayCount).fill(state));
    } else {
      setLocalRelays(prev => {
        const next = [...prev];
        next[relay] = state;
        return next;
      });
    }
  };
  const [error, setError] = useState<string | null>(null);
  const send = async (relay: number | 'all', state: boolean) => {
    setError(null);
    try { await sendControl(relay, state); } catch (err) { setError(err instanceof Error ? err.message : 'Command not sent'); }
  };

  return (
    <div className="w-full h-full flex flex-col p-3 gap-2">
      {/* Header */}
      <div className="flex items-center justify-between shrink-0">
        <span className="text-[11px] font-semibold text-foreground/70 truncate">{widget.label}</span>
        {viewOnly ? (
          <span className="text-[10px] px-2 py-0.5 rounded border border-border/40 text-muted-foreground" title={CONTROL_DENIED_HINT}>View only</span>
        ) : <div className="flex gap-1.5">
          <button
            onClick={() => { void send('all', false); }}
            className="text-[10px] px-2 py-0.5 rounded border border-red-500/30 bg-red-500/08 text-red-400 hover:bg-red-500/15 transition-colors"
          >All OFF</button>
          <button
            onClick={() => { if (!isEditMode) setAllOnOpen(true); }}
            className="text-[10px] px-2 py-0.5 rounded border border-cyan-500/30 bg-cyan-500/08 text-cyan-400 hover:bg-cyan-500/15 transition-colors"
          >All ON</button>
        </div>}
        {allOnOpen && (
          <AllRelaysOnDialog deviceName={widget.label || 'This device'} count={relayCount} onConfirm={() => sendControl('all', true)} onClose={() => setAllOnOpen(false)} />
        )}
      </div>

      {error && <p role="alert" className="text-[10px] text-red-400">{error}</p>}

      {/* Relay grid */}
      <div
        className="flex-1 grid gap-1.5"
        style={{ gridTemplateColumns: `repeat(${Math.min(relayCount, 4)}, 1fr)` }}
      >
        {Array.from({ length: relayCount }).map((_, i) => {
          const on = relays[i] ?? false;
          return (
            <button
              key={i}
              onClick={() => { void send(i, !on); }}
              disabled={isEditMode || viewOnly}
              title={viewOnly ? CONTROL_DENIED_HINT : undefined}
              className={`flex flex-col items-center justify-center gap-0.5 rounded-lg border py-2 transition-all ${
                on
                  ? 'bg-cyan-500/12 border-cyan-500/35 text-cyan-400'
                  : 'bg-white/04 border-white/10 text-foreground/25 hover:border-white/20'
              }`}
            >
              <span className="text-[9px] text-muted-foreground/40">{labels[i] ?? `R${i + 1}`}</span>
              <span className={`text-[11px] font-bold ${on ? 'text-cyan-400' : 'text-foreground/25'}`}>
                {on ? 'ON' : 'OFF'}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
