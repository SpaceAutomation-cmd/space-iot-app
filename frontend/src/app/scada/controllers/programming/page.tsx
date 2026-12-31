'use client';

/**
 * Controller Programming — write rules for an ESP32 controller in four steps, keep them in a .wcplc
 * file, upload over USB (Web Serial) and watch the result. Same access as the 4G controllers module.
 */
import { MainLayout } from '@/components/MainLayout';
import { RoleGuard } from '@/components/RoleGuard';
import { ControllerProgramming } from '@/components/programming/ControllerProgramming';

export default function ControllerProgrammingPage() {
  return (
    <MainLayout>
      <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6">
        <RoleGuard permission="scada" subpage="controllers" showDenied>
          <ControllerProgramming />
        </RoleGuard>
      </div>
    </MainLayout>
  );
}
