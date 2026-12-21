'use client';

/**
 * "Manage Sites" in the SCADA › Ground Monitoring header (outside the sandboxed dashboard iframe).
 * Shown only to the roles the API lets register sites (engineer / admin / super_admin); the API
 * enforces the same rule. `onSitesChanged` runs when the dialog closes after at least one change,
 * so the page can refresh the dashboard's site list once.
 */
import { useState } from 'react';
import { MapPin } from 'lucide-react';
import { useRole } from '@/hooks/useRole';
import { canManageGroundSites } from '@/lib/groundSites';
import { GroundSitesManagerDialog } from '@/components/ground-monitoring/GroundSitesManagerDialog';
import { canCalibrateGroundSite } from '@/lib/groundCalibrationBridge';

export function ManageGroundSitesButton({ onSitesChanged }: { onSitesChanged?: () => void }) {
  const access = useRole();
  const { role } = access;
  const [open, setOpen] = useState(false);
  const [changed, setChanged] = useState(false);

  if (!canManageGroundSites(role)) return null;

  const close = () => {
    setOpen(false);
    if (changed) {
      setChanged(false);
      onSitesChanged?.();
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-xl border border-border/50 bg-card/80 hover:border-brand-500/40 transition-colors"
      >
        <MapPin className="w-4 h-4" aria-hidden="true" /> Manage Sites
      </button>
      <GroundSitesManagerDialog open={open} role={role} canCalibrate={canCalibrateGroundSite(access)} onClose={close} onChanged={() => setChanged(true)} />
    </>
  );
}

export default ManageGroundSitesButton;
