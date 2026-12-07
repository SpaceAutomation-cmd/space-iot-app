'use client';

import { ReactNode } from 'react';
import { useRole, UserRole, PagePermission } from '@/hooks/useRole';
import { SUBPAGE_LABELS } from '@/lib/modulePermissions';
import { Shield } from 'lucide-react';

interface RoleGuardProps {
  roles?: UserRole[];
  permission?: PagePermission;
  subpage?: string;
  children: ReactNode;
  fallback?: ReactNode;
  showDenied?: boolean;
}

/**
 * Conditionally renders children based on role, permission, or subpage permission.
 *
 * Usage:
 *   <RoleGuard roles={['admin', 'engineer']}>...</RoleGuard>
 *   <RoleGuard permission="devices">...</RoleGuard>
 *   <RoleGuard permission="reports" subpage="pump">...</RoleGuard>
 *   <RoleGuard permission="scada" subpage="controllers" showDenied>...</RoleGuard>   (module key scada.controllers)
 *
 * Page / module checks follow lib/modulePermissions.ts, the same rules the backend enforces.
 */
export function RoleGuard({ roles, permission, subpage, children, fallback, showDenied = false }: RoleGuardProps) {
  const { role, hasPermission, canAccessSubpage } = useRole();

  const hasAccess = () => {
    if (subpage && permission) return canAccessSubpage(permission, subpage);
    if (permission) return hasPermission(permission);
    if (roles) return roles.includes(role as UserRole);
    return true;
  };

  if (!hasAccess()) {
    if (showDenied) {
      const moduleLabel = subpage && permission ? SUBPAGE_LABELS[`${permission}.${subpage}`] : undefined;
      return (
        <div role="alert" className="flex flex-col items-center justify-center gap-3 rounded-xl border border-border/40 bg-secondary/20 p-8 text-center">
          <Shield className="h-10 w-10 text-muted-foreground/40" aria-hidden="true" />
          <div>
            <p className="font-semibold text-foreground">Access Denied</p>
            <p className="mt-1 text-sm text-muted-foreground">
              {moduleLabel
                ? `"${moduleLabel}" is not enabled for your account. Ask an administrator to enable it in Admin Panel › Users › Permissions.`
                : subpage && permission
                ? `You don't have access to this section.`
                : permission
                ? `You need "${permission}" permission to access this area.`
                : `You need ${roles?.join(' or ')} role to access this area.`}
            </p>
          </div>
        </div>
      );
    }
    return fallback ? <>{fallback}</> : null;
  }

  return <>{children}</>;
}
