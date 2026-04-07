'use client';

import { useEffect } from 'react';
import { useSelector, useDispatch } from 'react-redux';
import { AnimatePresence, motion } from 'framer-motion';
import { AlertTriangle, XCircle, X } from 'lucide-react';
import { RootState, AppDispatch } from '@/store/store';
import { dismissAlert } from '@/store/slices/consoleSlice';
import type { ConsoleAlert } from '@/store/slices/consoleSlice';

const SEVERITY_CONFIG: Record<
  ConsoleAlert['severity'],
  { border: string; bg: string; Icon: React.ElementType; label: string; iconColor: string }
> = {
  warning: {
    border: 'border-amber-500/40',
    bg: 'bg-amber-500/10',
    Icon: AlertTriangle,
    label: 'Warning',
    iconColor: '#f59e0b',
  },
  critical: {
    border: 'border-red-500/40',
    bg: 'bg-red-500/10',
    Icon: XCircle,
    label: 'Critical',
    iconColor: '#ef4444',
  },
};

function AlertItem({ alert }: { alert: ConsoleAlert }) {
  const dispatch = useDispatch<AppDispatch>();
  const cfg = SEVERITY_CONFIG[alert.severity];

  useEffect(() => {
    const timer = setTimeout(() => dispatch(dismissAlert(alert.id)), 5000);
    return () => clearTimeout(timer);
  }, [alert.id, dispatch]);

  return (
    <motion.div
      layout
      initial={{ opacity: 0, x: 60, scale: 0.95 }}
      animate={{ opacity: 1, x: 0, scale: 1 }}
      exit={{ opacity: 0, x: 60, scale: 0.9 }}
      transition={{ type: 'spring', damping: 20, stiffness: 220 }}
      className={`flex items-start gap-3 w-72 rounded-xl border ${cfg.border} ${cfg.bg} backdrop-blur-xl p-3 shadow-2xl`}
    >
      <cfg.Icon
        className="h-4 w-4 shrink-0 mt-0.5"
        style={{ color: cfg.iconColor }}
      />
      <div className="flex-1 min-w-0">
        <p className="text-xs font-semibold truncate">{alert.label}</p>
        <p className="text-[10px] text-muted-foreground mt-0.5">
          {cfg.label}: value is{' '}
          <span className="font-mono font-semibold">{alert.value}</span>
        </p>
      </div>
      <button
        onClick={() => dispatch(dismissAlert(alert.id))}
        className="text-muted-foreground/50 hover:text-muted-foreground transition-colors shrink-0 mt-0.5"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </motion.div>
  );
}

export function ConsoleAlertToast() {
  const alerts = useSelector((s: RootState) => s.console.activeAlerts);
  const visible = alerts.slice(0, 3);

  if (visible.length === 0) return null;

  return (
    <div className="fixed bottom-6 right-6 z-[60] pointer-events-none">
      <div className="flex flex-col gap-2 items-end pointer-events-auto">
        <AnimatePresence mode="popLayout">
          {visible.map(alert => (
            <AlertItem key={alert.id} alert={alert} />
          ))}
        </AnimatePresence>
      </div>
    </div>
  );
}
