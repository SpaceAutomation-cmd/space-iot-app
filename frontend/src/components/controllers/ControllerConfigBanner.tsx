'use client';

/**
 * Non-blocking notice for the server-wide 4G controller switches (audit P1-7): explains why every
 * controller looks offline (controller MQTT subscription off) or why output commands are refused
 * (CONTROLLER_COMMANDS_ENABLED off). Renders nothing while both are on or not yet reported.
 */
import { useSelector } from 'react-redux';
import { AlertTriangle } from 'lucide-react';
import { RootState } from '@/store/store';
import { controllerConfigWarnings } from '@/lib/controllerFeatureFlags';

export function ControllerConfigBanner({ className = '' }: { className?: string }) {
  const flags = useSelector((s: RootState) => s.controllers.featureFlags);
  const warnings = controllerConfigWarnings(flags);
  if (warnings.length === 0) return null;
  return (
    <div role="status" className={`space-y-2 ${className}`}>
      {warnings.map((w) => (
        <div
          key={w.key}
          className="flex items-start gap-2.5 px-4 py-3 rounded-xl border border-amber-500/30 bg-amber-500/5 text-sm text-amber-700 dark:text-amber-300"
        >
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
          <div>
            <p className="font-semibold">{w.title}</p>
            <p className="text-xs mt-0.5 opacity-90">{w.text}</p>
          </div>
        </div>
      ))}
    </div>
  );
}
