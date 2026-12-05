'use client';

/** SCADA › Projects, Plants & Sites (Phase 2B). Read for SCADA users; changes for engineers / admins. */
import { MainLayout } from '@/components/MainLayout';
import { RoleGuard } from '@/components/RoleGuard';
import { HierarchyManager } from '@/components/hierarchy/HierarchyManager';

export default function HierarchyPage() {
  return (
    <MainLayout>
      <div className="container mx-auto px-4 py-6 md:py-8 max-w-6xl">
        <RoleGuard permission="scada" showDenied>
          <HierarchyManager />
        </RoleGuard>
      </div>
    </MainLayout>
  );
}
