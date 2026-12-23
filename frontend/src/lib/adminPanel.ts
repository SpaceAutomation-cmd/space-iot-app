/**
 * Admin Panel (app/admin/page.tsx): which tabs a signed-in user gets, which Overview they see, and
 * the rules of the inline role selector on the Users tab.
 *
 * Every rule here is a UI convenience only. The backend decides: /api/admin/* requires admin or
 * super_admin, /api/admin/super-overview requires super_admin, and PATCH /api/admin/users/:id/role
 * refuses super_admin as a target role, the designated super admin account, and admin accounts for
 * regular admins (adminController.updateUserRole). The UI never offers what the API would refuse.
 *
 * Gates read the stored role itself (auth.user.role), never useRole(): in Single User Mode useRole
 * reports every account as 'admin', but the API still checks the real role.
 */
import { API_BASE_URL } from '@/lib/config';
import { apiFetch } from '@/lib/apiFetch';
import type { PagePermission, UserRole } from '@/hooks/useRole';
import type { RoleMatrix } from '@/lib/modulePermissions';

// ─── Shapes returned by /api/admin/users and /api/roles ─────────────────────────

export interface AdminUser {
  _id: string;
  name: string;
  email: string;
  role: UserRole;
  permissions: PagePermission[];
  subpagePermissions?: string[];
  /** false / missing: legacy account whose module list predates per-module permissions. */
  subpagePermissionsExplicit?: boolean;
  /**
   * Module catalogue version the lists were saved at (missing = 1). A module added later (Ground
   * Monitoring Calibration) shows the role default until the user is saved (lib/modulePermissions.ts).
   */
  subpagePermissionsVersion?: number | null;
  /** Custom role (Role slug) whose matrix set this user's pages and modules. */
  customRole?: string | null;
  /** true: pages / modules were set by hand; role changes no longer reach this user. */
  permissionsOverride?: boolean;
  isActive: boolean;
  authProvider: 'local' | 'google';
  createdAt: string;
  roleAssignedAt?: string;
  roleAssignedBy?: { name: string; email: string };
  phone?: string;
  department?: string;
  village?: string;
  project?: string;
  userType?: 'individual' | 'team';
  purposeType?: string;
}

/**
 * A role from /api/roles. Custom roles are no longer created in the Admin Panel, but existing ones
 * stay assigned, keep their matrix and can still be applied or removed under Edit User › Role.
 */
export interface DynamicRole {
  _id: string;
  name: string;
  slug: string;
  description?: string;
  color?: string;
  isSystem: boolean;
  /** Row key (page row or module row such as 'scada.controllers') -> action -> allowed. */
  permissions: RoleMatrix;
  memberCount?: number;
}

// ─── Tabs ──────────────────────────────────────────────────────────────────────

export type AdminTabId = 'overview' | 'users' | 'siteAccess' | 'system';
export interface AdminTab { id: AdminTabId; label: string }

/** Exactly role === 'super_admin' (not admin, not Admin Access Mode, not Single User Mode). */
export const isSuperAdminRole = (role: unknown): boolean => role === 'super_admin';

/** Roles the admin API serves. Anyone else gets no tabs and the page sends no admin request. */
export const canManageAdminPanel = (role: unknown): boolean => role === 'admin' || role === 'super_admin';

/** super_admin: Overview, Users, Site Access, System. admin: the first three. Anyone else: none. */
export function adminTabsFor(role: unknown): AdminTab[] {
  if (!canManageAdminPanel(role)) return [];
  const tabs: AdminTab[] = [
    { id: 'overview', label: 'Overview' },
    { id: 'users', label: 'Users' },
    { id: 'siteAccess', label: 'Site Access' },
  ];
  if (isSuperAdminRole(role)) tabs.push({ id: 'system', label: 'System' });
  return tabs;
}

/** The requested tab if this role has it, else Overview (e.g. System after a demotion). */
export function resolveAdminTab(requested: AdminTabId, role: unknown): AdminTabId {
  return adminTabsFor(role).some((t) => t.id === requested) ? requested : 'overview';
}

/** Which Overview the single Overview tab shows: the Super Admin dashboard, the standard one, or none. */
export function overviewVariantFor(role: unknown): 'super' | 'standard' | null {
  if (isSuperAdminRole(role)) return 'super';
  if (role === 'admin') return 'standard';
  return null;
}

// ─── Inline role selector (Users tab) ─────────────────────────────────────────

export interface InlineRoleCheck { allowed: boolean; reason?: string }

/**
 * Whether the signed-in user may change `target`'s role from the inline selector. The self-row is
 * found by the account id, never by name or email. Mirrors updateUserRole's refusals so the selector
 * is disabled instead of failing; the API still enforces each rule.
 */
export function inlineRoleCheck(
  viewer: { id?: string | null; role?: string | null },
  target: { _id: string; role: string },
): InlineRoleCheck {
  if (!canManageAdminPanel(viewer.role) || !viewer.id) return { allowed: false, reason: 'Only administrators can change roles' };
  if (target._id === viewer.id) return { allowed: false, reason: 'You cannot change your own role' };
  if (target.role === 'super_admin') return { allowed: false, reason: 'The Super Admin role cannot be changed' };
  if (!isSuperAdminRole(viewer.role) && target.role === 'admin') {
    return { allowed: false, reason: 'Only the Super Admin can change admin accounts' };
  }
  return { allowed: true };
}

export interface RoleOption { value: string; assignable: boolean }

/**
 * Options of the inline selector: every assignable role (super_admin never is), plus the user's
 * current role first if it is not assignable (super_admin, or a legacy role such as operator), so
 * the selector always shows the role the account really has.
 */
export function roleOptionsFor(assignable: readonly string[], current: string | undefined): RoleOption[] {
  const roles = assignable.filter((r) => r !== 'super_admin');
  const options = roles.map((value) => ({ value, assignable: true }));
  return current && !roles.includes(current) ? [{ value: current, assignable: false }, ...options] : options;
}

/** Message for a refused or failed request: the API's message, else its error, else the status. */
export function apiErrorMessage(data: unknown, status: number, fallback: string): string {
  const body = (data && typeof data === 'object' ? data : {}) as { message?: unknown; error?: unknown };
  if (typeof body.message === 'string' && body.message.trim()) return body.message;
  if (typeof body.error === 'string' && body.error.trim()) return body.error;
  return `${fallback} (${status})`;
}

/**
 * PATCH /api/admin/users/:id/role, the same request Edit User › Role sends. resetPermissions: the
 * API resets pages and modules to the user's access source (their custom role's matrix if they
 * have one, otherwise the new role's preset). Resolves to the updated user; rejects with the API's
 * message.
 */
export async function saveUserRole(
  userId: string,
  role: string,
  fetcher: typeof apiFetch = apiFetch,
): Promise<Partial<AdminUser>> {
  const res = await fetcher(`${API_BASE_URL}/api/admin/users/${encodeURIComponent(userId)}/role`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ role, resetPermissions: true }),
  });
  let data: unknown = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) throw new Error(apiErrorMessage(data, res.status, 'Failed to update role'));
  const user = (data as { user?: Partial<AdminUser> } | null)?.user;
  return user && typeof user === 'object' ? user : { role: role as UserRole };
}
