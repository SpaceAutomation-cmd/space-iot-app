'use client';

/**
 * SCADA › Provisioning (fleet commissioning): versioned board pinout library (Fleet Provisioning
 * module users read; engineers / admins edit), provisioning batch tokens and the Plug & Approve
 * "Pending devices" inbox (engineers / admins only; the backend enforces the module, roles and scope).
 */
import { useState } from 'react';
import { CircuitBoard, KeyRound, PlugZap, Rocket } from 'lucide-react';
import { MainLayout } from '@/components/MainLayout';
import { RoleGuard } from '@/components/RoleGuard';
import { useRole } from '@/hooks/useRole';
import { canManageProvisioning } from '@/lib/provisioning';
import { BoardProfileLibrary } from '@/components/fleet/BoardProfileLibrary';
import { ProvisioningTokensManager } from '@/components/fleet/ProvisioningTokensManager';
import { PendingDevicesInbox } from '@/components/fleet/PendingDevicesInbox';
import { usePendingInbox } from '@/hooks/usePendingInbox';
import { badgeText } from '@/lib/pendingInbox';

export default function ProvisioningPage() {
  const { role, canAccessModule } = useRole();
  const canManage = canManageProvisioning(role);   // UI hint; the backend enforces roles
  // The whole screen needs the Fleet Provisioning module (guard below). The inbox hook runs outside
  // the guard, so it is gated too: no polling or socket room without the module.
  const moduleOn = canAccessModule('scada.provisioning');
  const [tab, setTab] = useState<'profiles' | 'tokens' | 'pending'>('profiles');
  const pendingInbox = usePendingInbox(canManage && moduleOn);
  const pendingBadge = badgeText(pendingInbox.count);
  return (
    <MainLayout>
      <div className="container mx-auto px-4 py-6 md:py-8 max-w-6xl">
        <RoleGuard permission="scada" subpage="provisioning" showDenied>
          <div className="space-y-5">
            <header>
              <h1 className="flex items-center gap-2 text-xl sm:text-2xl font-bold"><Rocket className="w-5 h-5 text-brand-600 dark:text-brand-400" aria-hidden="true" /> Fleet provisioning</h1>
              <p className="text-sm text-muted-foreground mt-0.5">
                ESP32 + EC200U-CN board revisions and zero-touch batch tokens. Register controllers (one by one or by CSV) and arm them under 4G Controllers.
              </p>
            </header>
            <div role="tablist" aria-label="Provisioning" className="inline-flex rounded-xl border border-border/50 bg-card/60 p-1">
              <button type="button" role="tab" aria-selected={tab === 'profiles'} onClick={() => setTab('profiles')}
                className={`flex items-center gap-2 px-3 py-1.5 text-sm rounded-lg ${tab === 'profiles' ? 'bg-brand-500/15 text-brand-700 dark:text-brand-300 font-medium' : 'text-muted-foreground'}`}>
                <CircuitBoard className="w-4 h-4" aria-hidden="true" /> Board pinout library
              </button>
              {canManage && (
                <button type="button" role="tab" aria-selected={tab === 'tokens'} onClick={() => setTab('tokens')}
                  className={`flex items-center gap-2 px-3 py-1.5 text-sm rounded-lg ${tab === 'tokens' ? 'bg-brand-500/15 text-brand-700 dark:text-brand-300 font-medium' : 'text-muted-foreground'}`}>
                  <KeyRound className="w-4 h-4" aria-hidden="true" /> Batch tokens
                </button>
              )}
              {canManage && (
                <button type="button" role="tab" aria-selected={tab === 'pending'} onClick={() => setTab('pending')}
                  className={`flex items-center gap-2 px-3 py-1.5 text-sm rounded-lg ${tab === 'pending' ? 'bg-brand-500/15 text-brand-700 dark:text-brand-300 font-medium' : 'text-muted-foreground'}`}>
                  <PlugZap className="w-4 h-4" aria-hidden="true" /> Pending devices
                  {pendingBadge && <span className="min-w-[1.25rem] px-1.5 py-0.5 rounded-full bg-brand-500 text-white text-[10px] font-semibold leading-none tabular-nums" aria-label={`${pendingInbox.count} waiting`}>{pendingBadge}</span>}
                </button>
              )}
            </div>
            {tab === 'profiles' || !canManage
              ? <BoardProfileLibrary canManage={canManage} />
              : tab === 'pending'
                ? <PendingDevicesInbox inbox={pendingInbox} />
                : <ProvisioningTokensManager isAdmin={role === 'admin' || role === 'super_admin'} />}
          </div>
        </RoleGuard>
      </div>
    </MainLayout>
  );
}
