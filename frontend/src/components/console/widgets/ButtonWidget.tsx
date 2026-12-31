'use client';

import { useState } from 'react';
import { Loader2, Zap, AlertCircle } from 'lucide-react';
import type { ConsoleWidget, WidgetLiveValue } from '@/store/slices/consoleSlice';
import { sendWidgetControl } from './shared/sendControl';
import { useCanControlEquipment } from '@/hooks/useCanControlEquipment';
import { CONTROL_DENIED_HINT } from '@/lib/equipmentControl';
import { ValveOnDialog } from '@/components/valves/valveActions';

interface Props {
  widget: ConsoleWidget;
  liveValue?: WidgetLiveValue;
  isEditMode: boolean;
  onConfigOpen: (id: string) => void;
}

export function ButtonWidget({ widget, isEditMode }: Props) {
  const viewOnly = !useCanControlEquipment();   // non-control roles cannot operate equipment
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const color = widget.color || '#00e5ff';

  // Valve buttons act once per click: ON asks for a time first, OFF goes at once.
  const isValve = widget.onPress?.apiType === 'valve';
  const [askTime, setAskTime] = useState(false);

  const showError = (msg: string) => {
    setError(msg);
    setTimeout(() => setError(null), 4000);
  };

  const handleValveClick = async () => {
    if (isEditMode || viewOnly) return;
    const action = widget.onPress?.valveAction ?? 'ON';
    if (action === 'ON') { setAskTime(true); return; }
    if (action !== 'OFF') { showError('PULSE is not supported. Choose ON or OFF in the widget settings.'); return; }
    setLoading(true);
    try {
      await sendWidgetControl(widget, 0, { action: 'OFF' });
    } catch (err) {
      showError(err instanceof Error ? err.message : 'Command failed');
    } finally {
      setLoading(false);
    }
  };

  const handleMouseDown = async () => {
    if (isValve || isEditMode || viewOnly || loading) return;
    setLoading(true);
    try {
      await sendWidgetControl(widget, widget.onPress?.pressValue ?? 1);
    } catch (err) {
      showError(err instanceof Error ? err.message : 'Command failed');
    } finally {
      setLoading(false);
    }
  };

  const handleMouseUp = async () => {
    if (isValve || isEditMode || viewOnly || loading) return;
    const rv = widget.onPress?.releaseValue;
    if (rv !== undefined && rv !== null) {
      try {
        await sendWidgetControl(widget, rv);
      } catch (err) {
        showError(err instanceof Error ? err.message : 'Release failed');
      }
    }
  };

  return (
    <div className="w-full h-full flex flex-col items-center justify-center p-3 gap-1.5">
      <button
        onClick={isValve ? () => { void handleValveClick(); } : undefined}
        onMouseDown={handleMouseDown}
        onMouseUp={handleMouseUp}
        onTouchStart={handleMouseDown}
        onTouchEnd={handleMouseUp}
        disabled={isEditMode || viewOnly || loading}
        title={viewOnly ? CONTROL_DENIED_HINT : undefined}
        className="w-full flex-1 flex items-center justify-center gap-2 rounded-xl font-semibold text-sm transition-all active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed border"
        style={{
          borderColor: `${color}60`,
          background: `${color}18`,
          color,
          boxShadow: loading ? `0 0 20px ${color}40` : 'none',
        }}
      >
        {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Zap className="h-4 w-4" />}
        {widget.label || 'Press'}
      </button>
      {askTime && (
        <ValveOnDialog
          names={[widget.label || 'this valve']}
          onConfirm={(durationSec) => sendWidgetControl(widget, 1, { action: 'ON', durationSec })}
          onClose={() => setAskTime(false)}
        />
      )}
      {error && (
        <div className="flex items-center gap-1 text-[10px] text-red-400 w-full px-1">
          <AlertCircle className="h-3 w-3 shrink-0" />
          <span className="line-clamp-3" title={error}>{error}</span>
        </div>
      )}
    </div>
  );
}
