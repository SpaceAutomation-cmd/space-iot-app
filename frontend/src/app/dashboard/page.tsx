'use client';

/**
 * /dashboard: the SpaceIoT Command Center (components/dashboard/CommandCenter.tsx).
 *
 * Everything active across the platform at a glance: Groundwater sites, 4G controllers, valve
 * manifolds, legacy devices, network devices, LoRaWAN / TTN, alarms, broker health and recent
 * activity. Real data only, from existing owner-scoped APIs and Socket.IO rooms; each source loads
 * only with the page / module behind it (hooks/useCommandCenter.ts), and the backend enforces the same
 * page, module and ownership rules on every request and room join.
 */
import dynamic from 'next/dynamic';
import { MainLayout } from '@/components/MainLayout';
import { useRole } from '@/hooks/useRole';
import { CommandCenter } from '@/components/dashboard/CommandCenter';

// Live controller rooms load after first paint (socket.io-client is not in the initial bundle).
// Mounted only with the 4G Controllers module; room joins are ownership-checked server-side.
const ControllerLiveBridge = dynamic(
  () => import('@/components/dashboard/ControllerLiveBridge').then((m) => m.ControllerLiveBridge),
  { ssr: false },
);

export default function DashboardPage() {
  const { canAccessModule } = useRole();
  const canControllers = canAccessModule('scada.controllers');
  return (
    <MainLayout showFooter={false}>
      {canControllers && <ControllerLiveBridge />}
      <CommandCenter />
    </MainLayout>
  );
}
