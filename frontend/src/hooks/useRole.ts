import { useSelector } from 'react-redux';
import { RootState } from '@/store/store';
import {
  ALL_PAGES as CATALOGUE_PAGES, ROLE_DEFAULT_PAGES, SUBPAGE_DEFINITIONS as CATALOGUE_SUBPAGES,
  canAccessSubpage as resolveModuleAccess, effectivePages, type PermissionSubject,
} from '@/lib/modulePermissions';

export type UserRole =
  | 'super_admin'
  | 'admin'
  | 'ews'
  | 'ows'
  | 'wua'
  | 'survey'
  | 'executive_mechanic'
  | 'executive_electrical'
  | 'executive_civil'
  | 'supervisor'
  | 'quality_assurance'
  // Legacy aliases kept for backward compat with existing DB documents
  | 'engineer' | 'operator';

export type PagePermission =
  | 'dashboard'
  | 'devices'
  | 'scada'
  | 'oms'
  | 'reports'
  | 'tickets'
  | 'documents'
  | 'billing_view'
  | 'admin'
  | 'super_admin'
  | 'console';

export type PermissionAction = 'view' | 'create' | 'edit' | 'delete' | 'approve';
export type PermissionModule = 'dashboard' | 'tickets' | 'projects' | 'documents' | 'billing' | 'reports' | 'devices' | 'scada' | 'oms' | 'users' | 'admin';

export const ROLE_LABELS: Record<string, string> = {
  super_admin:           'Super Admin',
  admin:                 'Admin',
  ews:                   'EWS',
  ows:                   'OWS',
  wua:                   'WUA',
  survey:                'Survey',
  executive_mechanic:    'Executive (Mechanic)',
  executive_electrical:  'Executive (Electrical)',
  executive_civil:       'Executive (Civil)',
  supervisor:            'Supervisor',
  quality_assurance:     'Quality Assurance',
  engineer:              'EWS',
  operator:              'OWS',
};

/**
 * Module keys per page ('scada.controllers', 'reports.controllers', ...). Defined in
 * lib/modulePermissions.ts, which mirrors backend/src/models/modulePermissions.ts.
 */
export const SUBPAGE_DEFINITIONS = CATALOGUE_SUBPAGES;

export const PAGE_LABELS: Record<PagePermission, string> = {
  dashboard:    'Dashboard',
  devices:      'Devices',
  scada:        'SCADA',
  oms:          'OMS',
  reports:      'Reports',
  tickets:      'Tickets',
  documents:    'Documents',
  billing_view: 'Billing',
  admin:        'Admin Panel',
  super_admin:  'Super Admin',
  console:      'Console',
};

/** Page permissions per role (lib/modulePermissions.ts, shared with the backend). */
export const ROLE_DEFAULT_PERMISSIONS = ROLE_DEFAULT_PAGES as Record<string, PagePermission[]>;

export const ALL_ROLES: UserRole[] = [
  'admin', 'ews', 'ows', 'wua', 'survey',
  'executive_mechanic', 'executive_electrical', 'executive_civil',
  'supervisor', 'quality_assurance',
];

export const ALL_PAGES = CATALOGUE_PAGES as PagePermission[];

const FULL_PERMISSIONS: PagePermission[] = ALL_PAGES;
const MODULE_PERMISSION_MAP: Record<PermissionModule, PagePermission> = {
  dashboard: 'dashboard',
  tickets: 'tickets',
  projects: 'dashboard',
  documents: 'documents',
  billing: 'billing_view',
  reports: 'reports',
  devices: 'devices',
  scada: 'scada',
  oms: 'oms',
  users: 'admin',
  admin: 'admin',
};

export interface RoleHelpers {
  role: string;
  /**
   * Custom role (assigned under Admin Panel › Users › Edit User › Role) the user follows, or null. Its matrix is already applied to
   * the user's page / module lists, which every check below reads (sidebar, Ctrl+K, RoleGuard).
   */
  customRole: string | null;
  permissions: PagePermission[];
  isAdmin: boolean;
  isAdminRole: boolean;
  isSuperAdmin: boolean;
  isEngineer: boolean;
  isOperator: boolean;
  canWrite: boolean;
  canAdmin: boolean;
  isReadOnly: boolean;
  isSingleMode: boolean;
  userType: 'individual' | 'team';
  hasPermission: (page: PagePermission) => boolean;
  canAccess: (page: PagePermission) => boolean;
  canDo: (module: PermissionModule, action: PermissionAction) => boolean;
  /** Module check: canAccessSubpage('scada', 'controllers'). Same rules as the backend. */
  canAccessSubpage: (page: string, subpage: string) => boolean;
  /** Module check by full key: canAccessModule('scada.controllers'). */
  canAccessModule: (key: string) => boolean;
}

export function useRole(): RoleHelpers {
  const user = useSelector((state: RootState) => state.auth.user);
  const systemMode = useSelector((state: RootState) => state.config.mode);
  const adminAccessMode = useSelector((state: RootState) => state.config.adminAccessMode);

  const isSingleMode = systemMode === 'single';

  // In single-user mode: full admin access regardless of stored role
  if (isSingleMode) {
    return {
      role: 'admin',
      customRole: null,
      permissions: FULL_PERMISSIONS,
      isAdmin: true,
      isAdminRole: true,
      isSuperAdmin: false,
      isEngineer: true,
      isOperator: true,
      canWrite: true,
      canAdmin: true,
      isReadOnly: false,
      isSingleMode: true,
      userType: 'individual' as const,
      hasPermission: () => true,
      canAccess: () => true,
      canDo: () => true,
      canAccessSubpage: () => true,
      canAccessModule: () => true,
    };
  }

  // Team mode: use actual stored role + permissions
  const role = (user?.role ?? 'operator') as string;
  // Fall back to role defaults when stored array is empty or only has ['dashboard']
  // while the role should have more — catches legacy/broken DB documents
  const subject: PermissionSubject = {
    role,
    permissions: user?.permissions,
    subpagePermissions: user?.subpagePermissions,
    subpagePermissionsExplicit: user?.subpagePermissionsExplicit,
    subpagePermissionsVersion: user?.subpagePermissionsVersion,
  };
  const permissions = effectivePages(subject) as PagePermission[];
  const isSuperAdmin = role === 'super_admin';
  const isAdminRole = role === 'admin' || role === 'super_admin';
  const hasAdminBypass = isAdminRole && adminAccessMode === 'super';

  const hasPermission = (page: PagePermission): boolean => {
    if (hasAdminBypass) return true;
    return permissions.includes(page);
  };

  // Fine-grained action check with optional admin bypass mode.
  const canDo = (module: PermissionModule, action: PermissionAction): boolean => {
    if (hasAdminBypass) return true;

    const pagePermission = MODULE_PERMISSION_MAP[module];
    const canViewModule = hasPermission(pagePermission);
    const writeRoles: string[] = ['supervisor', 'ews', 'ows', 'engineer', 'admin', 'super_admin'];

    if (action === 'view') return canViewModule;
    if (action === 'create' || action === 'edit') return writeRoles.includes(role) && canViewModule;
    if (action === 'delete') return ['admin', 'super_admin'].includes(role) && canViewModule;
    if (action === 'approve') return ['supervisor', 'admin', 'super_admin'].includes(role) && canViewModule;
    return false;
  };

  const writeRoles = ['engineer', 'supervisor', 'ews', 'ows', 'admin', 'super_admin'];
  const canWrite = hasAdminBypass || writeRoles.includes(role);
  const canAdmin = hasPermission('admin');
  const userType: 'individual' | 'team' = user?.userType ?? 'team';

  // Module access (lib/modulePermissions.ts — the backend enforces the same rules on the API):
  // parent page on + module granted; legacy accounts fall back per page to every module.
  const canAccessModule = (key: string): boolean =>
    resolveModuleAccess(subject, key, { adminAccessMode, systemMode: 'team' });

  const canAccessSubpage = (page: string, subpage: string): boolean => {
    if (!SUBPAGE_DEFINITIONS[page]) return hasPermission(page as PagePermission); // page without modules
    return canAccessModule(`${page}.${subpage}`);
  };

  return {
    role,
    customRole: user?.customRole ?? null,
    permissions,
    isAdmin: hasAdminBypass,
    isAdminRole,
    isSuperAdmin,
    isEngineer: role === 'engineer' || role === 'ews',
    isOperator: role === 'operator' || role === 'ows',
    canWrite,
    canAdmin,
    isReadOnly: !canWrite,
    isSingleMode: false,
    userType,
    hasPermission,
    canAccess: hasPermission,
    canDo,
    canAccessSubpage,
    canAccessModule,
  };
}
