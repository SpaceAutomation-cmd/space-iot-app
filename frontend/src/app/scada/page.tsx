'use client';

import { MainLayout } from '@/components/MainLayout';
import { RoleGuard } from '@/components/RoleGuard';
import { ScadaHub } from '@/components/scada/ScadaHub';

export default function ScadaPage() {
  return (
    <MainLayout>
      <RoleGuard permission="scada" showDenied>
        <ScadaHub />
      </RoleGuard>
    </MainLayout>
  );
}
