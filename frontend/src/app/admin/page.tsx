'use client';

import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import type { KeyboardEvent } from 'react';
import { useSelector, useDispatch } from 'react-redux';
import { motion, AnimatePresence } from 'framer-motion';
import { MainLayout } from '@/components/MainLayout';
import { RoleGuard } from '@/components/RoleGuard';
import { RoleBadge } from '@/components/RoleBadge';
import { UserRole, ALL_ROLES, ROLE_LABELS } from '@/hooks/useRole';
import { RootState, AppDispatch } from '@/store/store';
import { fetchSystemConfig, setMode, setAdminAccessMode, SystemMode, AdminAccessMode } from '@/store/slices/configSlice';
import { API_BASE_URL, API_ENDPOINTS } from '@/lib/config';
import { apiFetch } from '@/lib/apiFetch';
import { describeFailedLoads } from '@/lib/failedLoads';
import {
  AdminTabId, AdminUser, DynamicRole,
  adminTabsFor, canManageAdminPanel, inlineRoleCheck, isSuperAdminRole, overviewVariantFor,
  resolveAdminTab, roleOptionsFor, saveUserRole,
} from '@/lib/adminPanel';
import {
  Users, Crown, RefreshCw, Shield, ToggleLeft, ToggleRight,
  Search, AlertTriangle, CheckCircle, Loader2, Plus, Trash2,
  MapPin, UserCheck, UserX, SlidersHorizontal, BarChart3,
  ChevronRight, ChevronDown, ChevronUp, Settings, Activity, Save, Tag, History, User,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { GroundSiteAccessPanel } from '@/components/admin/GroundSiteAccessPanel';
import { SuperAdminOverview } from '@/components/admin/SuperAdminOverview';
import { CreateUserModal, EditUserDrawer } from '@/components/admin/AdminUserForms';

// Admin Panel: Overview, Users, Site Access, and System (super_admin only). Tabs, Overview variant
// and inline role rules live in lib/adminPanel.ts; the Create / Edit User dialogs in
// components/admin/AdminUserForms.tsx. Custom roles are not created here any more; existing ones
// are still shown and assignable (Edit User › Role). Teams, roles and infrastructure data are no
// longer loaded by this page.

// ─── Types ───────────────────────────────────────────────────────────────────

interface Stats {
  totalUsers: number;
  activeUsers: number;
  roles: Record<string, { total: number; active: number }>;
}

interface ActivityLog {
  _id: string;
  userName: string;
  userEmail: string;
  userRole: string;
  action: string;
  module: string;
  target?: string;
  details?: string | Record<string, unknown>;
  timestamp: string;
}

/** Activity log module filter (System tab). */
const LOG_MODULES: { id: string; label: string }[] = [
  { id: 'dashboard', label: 'Dashboard' },
  { id: 'devices',   label: 'Devices' },
  { id: 'scada',     label: 'SCADA' },
  { id: 'oms',       label: 'OMS' },
  { id: 'reports',   label: 'Reports' },
  { id: 'tickets',   label: 'Tickets' },
  { id: 'documents', label: 'Documents' },
  { id: 'billing',   label: 'Billing' },
  { id: 'users',     label: 'Users' },
  { id: 'admin',     label: 'Admin' },
];

const TAB_ICONS: Record<AdminTabId, typeof Users> = {
  overview: BarChart3,
  users: Users,
  siteAccess: MapPin,
  system: Settings,
};

const roleLabel = (role: string) => (ROLE_LABELS as Record<string, string>)[role] ?? role;

/** JSON request headers. apiFetch adds the Authorization header (current token, shared refresh on 401). */
const JSON_HEADERS = { 'Content-Type': 'application/json' };

// ─── Toast ────────────────────────────────────────────────────────────────────

function Toast({ toast }: { toast: { msg: string; type: 'success' | 'error' } | null }) {
  return (
    <div role="status" aria-live="polite">
      <AnimatePresence>
        {toast && (
          <motion.div
            initial={{ opacity: 0, y: 24 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 24 }}
            className={`fixed bottom-6 right-4 sm:right-6 z-[100] flex items-center gap-2.5 rounded-xl border px-4 py-3 text-sm font-medium shadow-2xl backdrop-blur-xl ${
              toast.type === 'success'
                ? 'bg-emerald-950/90 border-emerald-500/40 text-emerald-300'
                : 'bg-red-950/90 border-red-500/40 text-red-300'
            }`}
          >
            {toast.type === 'success'
              ? <CheckCircle className="h-4 w-4 shrink-0" />
              : <AlertTriangle className="h-4 w-4 shrink-0" />}
            {toast.msg}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

// ─── Main Admin Page ──────────────────────────────────────────────────────────

export default function AdminPage() {
  const dispatch = useDispatch<AppDispatch>();
  const currentUser = useSelector((s: RootState) => s.auth.user);
  const systemMode = useSelector((s: RootState) => s.config.mode);
  const adminAccessMode = useSelector((s: RootState) => s.config.adminAccessMode);
  const configCompanyName = useSelector((s: RootState) => s.config.companyName);

  // Every gate reads the stored role itself (lib/adminPanel.ts). Until the signed-in user is known,
  // role is undefined: no tab, no protected content and no admin request.
  const role = currentUser?.role;
  const currentUserId = currentUser?._id;
  const canManage = canManageAdminPanel(role);
  const isSuperAdminUser = isSuperAdminRole(role);
  const overviewVariant = overviewVariantFor(role);
  /** /api/admin/stats feeds only the standard Overview (super_admin has its own dashboard). */
  const wantStats = overviewVariant === 'standard';
  const tabs = useMemo(() => adminTabsFor(role), [role]);

  // Overview is the default for admin and super_admin. A tab the role no longer has (System after
  // a demotion) falls back to Overview.
  const [requestedTab, setActiveTab] = useState<AdminTabId>('overview');
  const activeTab = resolveAdminTab(requestedTab, role);
  useEffect(() => {
    if (requestedTab !== activeTab) setActiveTab(activeTab);
  }, [requestedTab, activeTab]);

  const [users, setUsers] = useState<AdminUser[]>([]);
  const [customRoles, setCustomRoles] = useState<DynamicRole[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState<UserRole | ''>('');
  const [statusFilter, setStatusFilter] = useState<'active' | 'inactive' | ''>('');
  const [updating, setUpdating] = useState<string | null>(null);
  /** Inline role saves in flight: user id -> role being saved (shown in the selector meanwhile). */
  const [roleSaving, setRoleSaving] = useState<Record<string, string>>({});
  const roleSavingRef = useRef<Set<string>>(new Set());
  const [toast, setToast] = useState<{ msg: string; type: 'success' | 'error' } | null>(null);
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [editingUser, setEditingUser] = useState<AdminUser | null>(null);

  // System tab state
  const [activityLogs, setActivityLogs] = useState<ActivityLog[]>([]);
  const [logsLoading, setLogsLoading] = useState(false);
  const [companyNameInput, setCompanyNameInput] = useState('');
  const [systemSaving, setSystemSaving] = useState(false);
  const [logPage, setLogPage] = useState(1);
  const [logModule, setLogModule] = useState('');

  const showToast = useCallback((msg: string, type: 'success' | 'error' = 'success') => {
    setToast({ msg, type });
    setTimeout(() => setToast(null), 3500);
  }, []);

  // Users (Users and Site Access tabs), custom role names (shown on users, assignable in Edit User)
  // and, for the standard Overview only, the user stats.
  const fetchData = useCallback(async () => {
    setLoading(true);
    try {
      const [usersRes, rolesRes, statsRes] = await Promise.all([
        apiFetch(`${API_BASE_URL}/api/admin/users?limit=200`, { headers: JSON_HEADERS }),
        apiFetch(API_ENDPOINTS.ROLES, { headers: JSON_HEADERS }),
        wantStats ? apiFetch(`${API_BASE_URL}/api/admin/stats`, { headers: JSON_HEADERS }) : Promise.resolve(null),
      ]);
      if (usersRes.ok) { const d = await usersRes.json(); setUsers(d.users ?? []); }
      if (rolesRes.ok) { const d = await rolesRes.json(); setCustomRoles(((d.roles ?? []) as DynamicRole[]).filter(r => !r.isSystem)); }
      if (statsRes?.ok) { const d = await statsRes.json(); setStats(d.stats ?? null); }
      // A refused or failing request used to leave its list silently empty (audit P3).
      const failed = describeFailedLoads([['users', usersRes], ['roles', rolesRes], ...(statsRes ? [['stats', statsRes] as [string, Response]] : [])]);
      if (failed) showToast(`Could not load ${failed}`, 'error');
    } catch {
      showToast('Failed to load data', 'error');
    } finally {
      setLoading(false);
    }
  }, [showToast, wantStats]);

  /** Quiet stats reload after a role change (role distribution on the standard Overview). */
  const refreshStats = useCallback(async () => {
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/admin/stats`, { headers: JSON_HEADERS });
      if (res.ok) { const d = await res.json(); setStats(d.stats ?? null); }
    } catch {
      // The next Refresh reloads them.
    }
  }, []);

  const fetchLogs = useCallback(async (page = 1, module = '') => {
    setLogsLoading(true);
    try {
      const params = new URLSearchParams({ page: String(page), limit: '30' });
      if (module) params.set('module', module);
      const res = await apiFetch(`${API_ENDPOINTS.ACTIVITY_LOGS}?${params}`, { headers: JSON_HEADERS });
      if (res.ok) { const d = await res.json(); setActivityLogs(d.logs ?? []); }
      else showToast(`Could not load activity logs (${res.status})`, 'error');
    } catch {
      showToast('Failed to load activity logs', 'error');
    } finally {
      setLogsLoading(false);
    }
  }, [showToast]);

  // System config save
  const saveSystemConfig = useCallback(async () => {
    setSystemSaving(true);
    try {
      const res = await apiFetch(API_ENDPOINTS.SYSTEM_CONFIG, {
        method: 'PATCH', headers: JSON_HEADERS,
        body: JSON.stringify({ mode: systemMode, adminAccessMode, companyName: companyNameInput }),
      });
      const d = await res.json();
      if (!res.ok) throw new Error(d.message || 'Failed');
      dispatch(fetchSystemConfig());
      showToast('System config saved');
    } catch (e: unknown) {
      showToast(e instanceof Error ? e.message : 'Failed', 'error');
    } finally {
      setSystemSaving(false);
    }
  }, [systemMode, adminAccessMode, companyNameInput, dispatch, showToast]);

  useEffect(() => { if (canManage) fetchData(); }, [canManage, fetchData]);
  useEffect(() => { setCompanyNameInput(configCompanyName); }, [configCompanyName]);
  useEffect(() => {
    if (activeTab === 'system' && isSuperAdminUser) fetchLogs(logPage, logModule);
  }, [activeTab, isSuperAdminUser, fetchLogs, logPage, logModule]);

  const handleToggleActive = async (userId: string, current: boolean) => {
    setUpdating(userId);
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/admin/users/${userId}/active`, {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({ isActive: !current })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || data.error);
      setUsers(prev => prev.map(u => u._id === userId ? { ...u, isActive: !current } : u));
      showToast(`Account ${!current ? 'enabled' : 'disabled'}`);
    } catch (e: unknown) {
      showToast(e instanceof Error ? e.message : 'Failed to update', 'error');
    } finally {
      setUpdating(null);
    }
  };

  const handleDeleteUser = async (user: AdminUser) => {
    if (!confirm(`Delete ${user.name}? This cannot be undone.`)) return;
    setUpdating(user._id);
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/admin/users/${user._id}`, {
        method: 'DELETE',
        headers: JSON_HEADERS,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || data.error);
      setUsers(prev => prev.filter(u => u._id !== user._id));
      showToast(`${user.name} deleted`);
    } catch (e: unknown) {
      showToast(e instanceof Error ? e.message : 'Failed to delete', 'error');
    } finally {
      setUpdating(null);
    }
  };

  /**
   * Inline role selector: saves on selection through PATCH /api/admin/users/:id/role (the request
   * Edit User › Role sends). The selector shows the chosen role while saving and is disabled; one
   * save per user at a time. Success merges the API's user (pages and modules were reset to the
   * user's access source); failure keeps the saved role and shows the API's message.
   */
  const handleInlineRoleChange = async (target: AdminUser, nextRole: string) => {
    if (nextRole === target.role || roleSavingRef.current.has(target._id)) return;
    if (!inlineRoleCheck({ id: currentUserId, role }, target).allowed) return;
    if (!ALL_ROLES.includes(nextRole as UserRole)) return;
    roleSavingRef.current.add(target._id);
    setRoleSaving(prev => ({ ...prev, [target._id]: nextRole }));
    try {
      const updated = await saveUserRole(target._id, nextRole);
      setUsers(prev => prev.map(u => u._id === target._id ? { ...u, ...updated, role: (updated.role ?? nextRole) as UserRole } : u));
      showToast(`${target.name}: role changed to ${roleLabel(nextRole)}`);
      if (wantStats) void refreshStats();
    } catch (e: unknown) {
      showToast(`${e instanceof Error ? e.message : 'Failed to update role'}. Role kept as ${roleLabel(target.role)}.`, 'error');
    } finally {
      roleSavingRef.current.delete(target._id);
      setRoleSaving(prev => {
        const next = { ...prev };
        delete next[target._id];
        return next;
      });
    }
  };

  const filteredUsers = useMemo(() => users.filter(u => {
    if (roleFilter && u.role !== roleFilter) return false;
    if (statusFilter === 'active' && !u.isActive) return false;
    if (statusFilter === 'inactive' && u.isActive) return false;
    if (search) {
      const q = search.toLowerCase();
      return (
        u.name.toLowerCase().includes(q) ||
        u.email.toLowerCase().includes(q) ||
        u._id.toLowerCase().includes(q) ||
        (u.department || '').toLowerCase().includes(q) ||
        (u.phone || '').includes(q)
      );
    }
    return true;
  }), [users, roleFilter, statusFilter, search]);

  /** Arrow keys / Home / End move between tabs (WAI-ARIA tabs pattern, automatic activation). */
  const onTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = tabs.length - 1;
    const next = e.key === 'ArrowRight' ? (index === last ? 0 : index + 1)
      : e.key === 'ArrowLeft' ? (index === 0 ? last : index - 1)
      : e.key === 'Home' ? 0
      : e.key === 'End' ? last
      : -1;
    if (next < 0) return;
    e.preventDefault();
    setActiveTab(tabs[next].id);
    document.getElementById(`admin-tab-${tabs[next].id}`)?.focus();
  };

  // ─── Tab renderers ──────────────────────────────────────────────────────────
  // Plain render functions, CALLED (renderUsersTab()), never used as <UsersTab />. A component declared
  // inside AdminPage is a new component type on every render, so React unmounted and remounted the
  // whole tab on each state change: every keystroke in a search box lost focus.
  // These functions must not call hooks (they run conditionally); keep state in AdminPage or in a
  // top-level component (CreateUserModal, EditUserDrawer). tests/adminForms.test.mjs enforces this.

  // ─── Overview Tab (standard, admin) ─────────────────────────────────────────

  const renderOverviewTab = () => {
    if (!stats) {
      return (
        <p className="py-16 text-center text-sm text-muted-foreground" data-testid="admin-overview-empty">
          Overview data is not available. Use Refresh to try again.
        </p>
      );
    }

    const topRoles = ALL_ROLES
      .map(r => ({ role: r, ...(stats.roles[r] || { total: 0, active: 0 }) }))
      .filter(r => r.total > 0)
      .sort((a, b) => b.total - a.total);

    return (
      <div className="space-y-6" data-testid="admin-standard-overview">
        {/* Key metrics */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {[
            { label: 'Total Users',  value: stats.totalUsers,  icon: Users,     color: 'border-border/40 bg-secondary/10', ic: 'text-muted-foreground' },
            { label: 'Active',       value: stats.activeUsers, icon: UserCheck,  color: 'border-emerald-500/20 bg-emerald-500/5', ic: 'text-emerald-400' },
            { label: 'Inactive',     value: stats.totalUsers - stats.activeUsers, icon: UserX, color: 'border-red-500/20 bg-red-500/5', ic: 'text-red-400' },
            { label: 'Roles',        value: ALL_ROLES.filter(r => (stats.roles[r]?.total ?? 0) > 0).length, icon: Shield, color: 'border-brand-500/20 bg-brand-500/5', ic: 'text-brand-400' },
          ].map(s => (
            <div key={s.label} className={`rounded-xl border p-4 ${s.color}`}>
              <div className="flex items-center justify-between mb-2">
                <p className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">{s.label}</p>
                <s.icon className={`h-4 w-4 ${s.ic}`} />
              </div>
              <p className="text-2xl font-bold tabular-nums">{s.value}</p>
            </div>
          ))}
        </div>

        {/* Role distribution */}
        <div className="surface-card rounded-xl border border-border/40 p-5">
          <div className="flex items-center gap-2 mb-4">
            <BarChart3 className="h-4 w-4 text-muted-foreground" />
            <h3 className="text-sm font-semibold">Role Distribution</h3>
          </div>
          {topRoles.length === 0 ? (
            <p className="text-sm text-muted-foreground text-center py-4">No users assigned yet</p>
          ) : (
            <div className="space-y-2.5">
              {topRoles.slice(0, 10).map(({ role: r, total, active }) => (
                <div key={r} className="flex items-center gap-3">
                  <div className="w-32 shrink-0">
                    <RoleBadge role={r} size="sm" showFull />
                  </div>
                  <div className="flex-1 h-2 rounded-full bg-secondary/40 overflow-hidden">
                    <div
                      className="h-full rounded-full bg-brand-500 transition-all duration-500"
                      style={{ width: `${Math.round((total / Math.max(stats.totalUsers, 1)) * 100)}%` }}
                    />
                  </div>
                  <span className="text-xs text-muted-foreground tabular-nums w-16 text-right">
                    {active}/{total} active
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Recent users */}
        <div className="surface-card rounded-xl border border-border/40 p-5">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-semibold flex items-center gap-2">
              <Users className="h-4 w-4 text-muted-foreground" />
              Recently Added
            </h3>
            <button
              type="button"
              onClick={() => setActiveTab('users')}
              className="text-xs text-brand-400 hover:text-brand-300 flex items-center gap-1 transition-colors"
            >
              View all <ChevronRight className="h-3 w-3" />
            </button>
          </div>
          <div className="space-y-2">
            {[...users].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()).slice(0, 5).map(u => (
              <div key={u._id} className="flex items-center gap-3 p-2 rounded-lg hover:bg-secondary/20 transition-colors">
                <div className="w-8 h-8 rounded-full bg-secondary/60 flex items-center justify-center text-xs font-bold shrink-0">
                  {u.name.charAt(0).toUpperCase()}
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium truncate">{u.name}</p>
                  <p className="text-xs text-muted-foreground truncate">{u.email}</p>
                </div>
                <RoleBadge role={u.role} size="sm" />
                <span className={`h-2 w-2 rounded-full shrink-0 ${u.isActive ? 'bg-emerald-500' : 'bg-red-500'}`} />
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  };

  // ─── Users Tab ──────────────────────────────────────────────────────────────

  const renderUsersTab = () => (
    <div className="space-y-4">
      {/* Toolbar */}
      <div className="flex flex-col sm:flex-row gap-2">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground/50" aria-hidden="true" />
          <input
            type="search"
            aria-label="Search users"
            placeholder="Search name, email, user ID, phone, department…"
            value={search}
            onChange={e => setSearch(e.target.value)}
            className="w-full h-9 rounded-lg border border-border/50 bg-background pl-9 pr-3 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500/30"
          />
        </div>
        <div className="flex gap-2 shrink-0">
          <select
            aria-label="Filter by role"
            value={roleFilter}
            onChange={e => setRoleFilter(e.target.value as UserRole | '')}
            className="h-9 flex-1 sm:flex-none rounded-lg border border-border/50 bg-background px-2 text-sm dark:[color-scheme:dark] min-w-[110px]"
          >
            <option value="">All Roles</option>
            {ALL_ROLES.map(r => <option key={r} value={r}>{ROLE_LABELS[r]}</option>)}
          </select>
          <select
            aria-label="Filter by status"
            value={statusFilter}
            onChange={e => setStatusFilter(e.target.value as 'active' | 'inactive' | '')}
            className="h-9 flex-1 sm:flex-none rounded-lg border border-border/50 bg-background px-2 text-sm dark:[color-scheme:dark] min-w-[100px]"
          >
            <option value="">All Status</option>
            <option value="active">Active</option>
            <option value="inactive">Inactive</option>
          </select>
          <Button
            size="sm"
            onClick={() => setIsCreateOpen(true)}
            data-testid="create-user"
            className="btn-primary bg-brand-500 hover:bg-brand-600 text-white gap-1.5 shrink-0"
          >
            <Plus className="h-4 w-4" />
            <span className="hidden sm:inline">Create User</span>
            <span className="sr-only sm:hidden">Create User</span>
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>Showing {filteredUsers.length} of {users.length} users</span>
        <span>Changing a role saves at once and resets that user&apos;s pages and modules to the role&apos;s defaults (or their custom role).</span>
      </div>

      {loading ? (
        <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
          <Loader2 className="h-5 w-5 animate-spin" />
          Loading users…
        </div>
      ) : filteredUsers.length === 0 ? (
        <div className="flex flex-col items-center gap-2 py-16 text-sm text-muted-foreground">
          <Users className="h-8 w-8 opacity-30" />
          <p>No users found</p>
        </div>
      ) : (
        <div className="surface-card rounded-xl border border-border/40 overflow-hidden">
          <div className="hidden md:grid md:grid-cols-[minmax(0,2fr)_minmax(0,1.6fr)_7rem_7rem] gap-4 border-b border-border/30 bg-secondary/30 px-4 py-2.5 text-[11px] font-semibold uppercase tracking-widest text-muted-foreground" aria-hidden="true">
            <span>User</span><span>Role</span><span>Status</span><span className="text-right">Actions</span>
          </div>
          <ul className="divide-y divide-border/20" aria-label="Users">
            {filteredUsers.map(u => {
              const isProtected = !isSuperAdminUser && (u.role === 'admin' || u.role === 'super_admin');
              const isSelf = u._id === currentUserId;
              const isBusy = updating === u._id;
              const roleCheck = inlineRoleCheck({ id: currentUserId, role }, u);
              const pendingRole = roleSaving[u._id];
              const savingRole = pendingRole !== undefined;
              const customRoleName = u.customRole ? (customRoles.find(r => r.slug === u.customRole)?.name ?? u.customRole) : null;
              return (
                <li
                  key={u._id}
                  data-user-row={u._id}
                  className="grid grid-cols-1 gap-3 px-4 py-3 md:grid-cols-[minmax(0,2fr)_minmax(0,1.6fr)_7rem_7rem] md:items-center md:gap-4 hover:bg-secondary/10 transition-colors"
                >
                  {/* Name, email, user ID */}
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="h-8 w-8 rounded-full bg-secondary/60 flex items-center justify-center text-xs font-bold shrink-0" aria-hidden="true">
                      {u.name.charAt(0).toUpperCase()}
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-medium truncate">
                        {u.name}
                        {isSelf && <span className="ml-1 text-[10px] text-brand-400">(you)</span>}
                      </p>
                      <p className="text-xs text-muted-foreground truncate">{u.email}</p>
                      <p className="text-[10px] font-mono text-muted-foreground/60 truncate" title={u._id}>ID {u._id}</p>
                    </div>
                  </div>

                  {/* Current role + inline selector */}
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <RoleBadge role={u.role} size="sm" />
                    {customRoleName && (
                      <span className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] bg-indigo-500/10 text-indigo-400 border border-indigo-500/20" title={u.permissionsOverride ? 'Custom role (permissions set by hand)' : 'Custom role'}>
                        <Tag className="h-2.5 w-2.5" aria-hidden="true" />
                        {customRoleName}{u.permissionsOverride ? '*' : ''}
                      </span>
                    )}
                    <label htmlFor={`role-select-${u._id}`} className="sr-only">Role for {u.name}</label>
                    <select
                      id={`role-select-${u._id}`}
                      data-role-select={u._id}
                      value={pendingRole ?? u.role}
                      disabled={!roleCheck.allowed || savingRole}
                      aria-busy={savingRole}
                      title={roleCheck.reason ?? 'Change role (saves immediately)'}
                      onChange={e => { void handleInlineRoleChange(u, e.target.value); }}
                      className="h-8 min-w-0 flex-1 md:flex-none md:w-40 rounded-lg border border-border/50 bg-background px-2 text-xs dark:[color-scheme:dark] focus:outline-none focus:ring-2 focus:ring-brand-500/30 disabled:opacity-60 disabled:cursor-not-allowed"
                    >
                      {roleOptionsFor(ALL_ROLES, u.role).map(o => (
                        <option key={o.value} value={o.value} disabled={!o.assignable}>{roleLabel(o.value)}</option>
                      ))}
                    </select>
                    {savingRole && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" aria-label="Saving role" />}
                  </div>

                  {/* Status */}
                  <div>
                    <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                      u.isActive
                        ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400'
                        : 'bg-red-500/10 border-red-500/30 text-red-400'
                    }`}>
                      <span className={`h-1.5 w-1.5 rounded-full ${u.isActive ? 'bg-emerald-500' : 'bg-red-500'}`} />
                      {u.isActive ? 'Active' : 'Disabled'}
                    </span>
                  </div>

                  {/* Actions */}
                  <div className="flex items-center gap-1 md:justify-end">
                    {!isProtected && (
                      <button
                        type="button"
                        data-action="edit"
                        onClick={() => setEditingUser(u)}
                        className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-secondary/50 transition-colors"
                        title="Edit user"
                        aria-label={`Edit ${u.name}`}
                      >
                        <SlidersHorizontal className="h-4 w-4" />
                      </button>
                    )}
                    {!isProtected && !isSelf && (
                      <>
                        <button
                          type="button"
                          data-action="toggle-active"
                          disabled={isBusy}
                          onClick={() => handleToggleActive(u._id, u.isActive)}
                          className={`p-1.5 rounded-lg transition-colors disabled:opacity-50 ${
                            u.isActive
                              ? 'text-red-400/70 hover:text-red-400 hover:bg-red-500/10'
                              : 'text-emerald-400/70 hover:text-emerald-400 hover:bg-emerald-500/10'
                          }`}
                          title={u.isActive ? 'Disable account' : 'Enable account'}
                          aria-label={`${u.isActive ? 'Disable' : 'Enable'} ${u.name}`}
                        >
                          {isBusy ? <Loader2 className="h-4 w-4 animate-spin" /> :
                            u.isActive ? <ToggleRight className="h-4 w-4" /> : <ToggleLeft className="h-4 w-4" />}
                        </button>
                        <button
                          type="button"
                          data-action="delete"
                          disabled={isBusy}
                          onClick={() => handleDeleteUser(u)}
                          className="p-1.5 rounded-lg text-red-400/50 hover:text-red-400 hover:bg-red-500/10 transition-colors disabled:opacity-50"
                          title="Delete user"
                          aria-label={`Delete ${u.name}`}
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );

  // ─── System Tab (super_admin) ───────────────────────────────────────────────

  const renderSystemTab = () => (
    <div className="space-y-6">
      {/* Mode toggle */}
      <div className="surface-card rounded-xl border border-border/40 p-5 space-y-4">
        <div className="flex items-center gap-2 mb-1">
          <Settings className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">System Mode</h3>
        </div>
        <p className="text-xs text-muted-foreground">
          <strong>Single User Mode</strong> gives one operator full admin access with no RBAC restrictions. <strong>Team Mode</strong> enables full role-based access control for multi-user deployments.
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {(['single', 'team'] as SystemMode[]).map(m => (
            <button key={m} type="button" onClick={() => dispatch(setMode(m))} aria-pressed={systemMode === m}
              className={`flex items-center gap-3 rounded-xl border p-4 text-left transition-all ${
                systemMode === m
                  ? m === 'single'
                    ? 'border-amber-500/50 bg-amber-500/10'
                    : 'border-brand-500/50 bg-brand-500/10'
                  : 'border-border/40 hover:border-border/70'
              }`}>
              <div className={`flex h-9 w-9 items-center justify-center rounded-xl shrink-0 ${
                systemMode === m
                  ? m === 'single' ? 'bg-amber-500/20' : 'bg-brand-500/20'
                  : 'bg-secondary/30'
              }`}>
                {m === 'single'
                  ? <User className={`h-4 w-4 ${systemMode === m ? 'text-amber-400' : 'text-muted-foreground'}`} />
                  : <Users className={`h-4 w-4 ${systemMode === m ? 'text-brand-400' : 'text-muted-foreground'}`} />}
              </div>
              <div>
                <p className={`text-sm font-semibold ${systemMode === m ? (m === 'single' ? 'text-amber-300' : 'text-brand-300') : ''}`}>
                  {m === 'single' ? 'Single User Mode' : 'Team Mode'}
                </p>
                <p className="text-xs text-muted-foreground">
                  {m === 'single' ? 'Full access, no restrictions' : 'Role-based access control'}
                </p>
              </div>
              {systemMode === m && (
                <CheckCircle className={`h-4 w-4 ml-auto shrink-0 ${m === 'single' ? 'text-amber-400' : 'text-brand-400'}`} />
              )}
            </button>
          ))}
        </div>
        {systemMode === 'single' && (
          <div className="flex items-start gap-2 rounded-lg border border-amber-500/20 bg-amber-500/5 px-3 py-2 text-xs text-amber-400">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
            Single User Mode bypasses all role checks. All users get full admin access.
          </div>
        )}

        <div className="space-y-2 pt-1">
          <div className="flex items-center gap-2">
            <Shield className="h-4 w-4 text-muted-foreground" />
            <h4 className="text-sm font-semibold">Admin Access Mode (Team Mode)</h4>
          </div>
          <p className="text-xs text-muted-foreground">
            Choose whether admin role keeps full bypass or follows assigned page permissions in Team Mode.
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {(['super', 'rbac'] as AdminAccessMode[]).map(mode => (
              <button
                key={mode}
                type="button"
                onClick={() => dispatch(setAdminAccessMode(mode))}
                disabled={systemMode === 'single'}
                aria-pressed={adminAccessMode === mode}
                className={`flex items-center gap-3 rounded-xl border p-4 text-left transition-all ${
                  adminAccessMode === mode
                    ? mode === 'super'
                      ? 'border-red-500/40 bg-red-500/10'
                      : 'border-emerald-500/40 bg-emerald-500/10'
                    : 'border-border/40 hover:border-border/70'
                } ${systemMode === 'single' ? 'opacity-50 cursor-not-allowed' : ''}`}
              >
                <div className={`flex h-9 w-9 items-center justify-center rounded-xl shrink-0 ${
                  adminAccessMode === mode
                    ? mode === 'super' ? 'bg-red-500/20' : 'bg-emerald-500/20'
                    : 'bg-secondary/30'
                }`}>
                  {mode === 'super'
                    ? <Crown className={`h-4 w-4 ${adminAccessMode === mode ? 'text-red-400' : 'text-muted-foreground'}`} />
                    : <Shield className={`h-4 w-4 ${adminAccessMode === mode ? 'text-emerald-400' : 'text-muted-foreground'}`} />}
                </div>
                <div>
                  <p className={`text-sm font-semibold ${adminAccessMode === mode ? (mode === 'super' ? 'text-red-300' : 'text-emerald-300') : ''}`}>
                    {mode === 'super' ? 'Super Admin (Full Access)' : 'Strict RBAC for Admin'}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {mode === 'super'
                      ? 'Current behavior: admin bypasses permission checks'
                      : 'Admin can access only pages explicitly assigned'}
                  </p>
                </div>
                {adminAccessMode === mode && (
                  <CheckCircle className={`h-4 w-4 ml-auto shrink-0 ${mode === 'super' ? 'text-red-400' : 'text-emerald-400'}`} />
                )}
              </button>
            ))}
          </div>
          {systemMode === 'single' && (
            <div className="text-xs text-muted-foreground">
              This setting is ignored in Single User Mode and becomes active automatically in Team Mode.
            </div>
          )}
        </div>

        <div>
          <label htmlFor="system-company-name" className="block text-xs font-medium text-muted-foreground mb-1.5">Company Name</label>
          <input id="system-company-name" value={companyNameInput} onChange={e => setCompanyNameInput(e.target.value)}
            placeholder="e.g. Space Autotech"
            className="w-full h-9 rounded-lg border border-border/50 bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500/30" />
        </div>
        <Button size="sm" onClick={saveSystemConfig} disabled={systemSaving}
          className="btn-primary bg-brand-500 hover:bg-brand-600 text-white gap-2">
          {systemSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
          Save System Config
        </Button>
      </div>

      {/* Activity Log */}
      <div className="surface-card rounded-xl border border-border/40 p-5 space-y-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <History className="h-4 w-4 text-muted-foreground" />
            <h3 className="text-sm font-semibold">Activity Log</h3>
          </div>
          <div className="flex items-center gap-2">
            <select aria-label="Filter activity by module" value={logModule} onChange={e => { setLogModule(e.target.value); setLogPage(1); }}
              className="h-8 rounded-lg border border-border/50 bg-background px-2 text-xs dark:[color-scheme:dark] min-w-[110px]">
              <option value="">All modules</option>
              {LOG_MODULES.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
            </select>
            <button type="button" aria-label="Reload activity log" onClick={() => fetchLogs(logPage, logModule)} disabled={logsLoading}
              className="h-8 px-2.5 rounded-lg border border-border/50 text-muted-foreground hover:text-foreground hover:bg-secondary/30 transition-colors">
              <RefreshCw className={`h-3.5 w-3.5 ${logsLoading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {logsLoading ? (
          <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading logs…
          </div>
        ) : activityLogs.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-8 text-sm text-muted-foreground">
            <Activity className="h-6 w-6 opacity-30" />
            <p>No activity logs</p>
          </div>
        ) : (
          <div className="space-y-1.5">
            {activityLogs.map(log => (
              <div key={log._id} className="flex items-start gap-3 rounded-lg px-3 py-2.5 hover:bg-secondary/20 transition-colors">
                <div className="h-7 w-7 rounded-full bg-secondary/60 flex items-center justify-center text-[10px] font-bold shrink-0 mt-0.5">
                  {log.userName.charAt(0).toUpperCase()}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-xs font-medium">{log.userName}</span>
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-secondary/50 text-muted-foreground font-mono">
                      {log.action.replace(/_/g, ' ')}
                    </span>
                    {log.target && <span className="text-xs text-muted-foreground truncate">{log.target}</span>}
                  </div>
                  {log.details && <p className="text-[11px] text-muted-foreground mt-0.5 line-clamp-1">{typeof log.details === 'string' ? log.details : JSON.stringify(log.details)}</p>}
                  <p className="text-[10px] text-muted-foreground/60 mt-0.5">
                    {new Date(log.timestamp).toLocaleString()} · {log.module} · {log.userRole}
                  </p>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Pagination */}
        <div className="flex items-center justify-between pt-1 border-t border-border/20">
          <p className="text-xs text-muted-foreground">Page {logPage}</p>
          <div className="flex gap-1">
            <button type="button" aria-label="Previous page" onClick={() => setLogPage(p => Math.max(1, p - 1))} disabled={logPage === 1}
              className="h-7 px-2.5 rounded-lg border border-border/50 text-xs text-muted-foreground hover:text-foreground hover:bg-secondary/30 disabled:opacity-40 transition-colors">
              <ChevronUp className="h-3.5 w-3.5 -rotate-90" />
            </button>
            <button type="button" aria-label="Next page" onClick={() => setLogPage(p => p + 1)} disabled={activityLogs.length < 30}
              className="h-7 px-2.5 rounded-lg border border-border/50 text-xs text-muted-foreground hover:text-foreground hover:bg-secondary/30 disabled:opacity-40 transition-colors">
              <ChevronDown className="h-3.5 w-3.5 -rotate-90" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  // ─── Render ─────────────────────────────────────────────────────────────────

  return (
    <MainLayout>
      <RoleGuard roles={['admin', 'super_admin']} showDenied>
        {!currentUser ? (
          <div className="flex items-center justify-center gap-2 py-24 text-sm text-muted-foreground" data-testid="admin-auth-loading">
            <Loader2 className="h-5 w-5 animate-spin" />
            Loading…
          </div>
        ) : !canManage ? (
          <div role="alert" data-testid="admin-denied" className="container max-w-xl py-16 text-center text-sm text-muted-foreground">
            <Shield className="mx-auto mb-3 h-10 w-10 opacity-40" aria-hidden="true" />
            The Admin Panel is available to admin and super_admin accounts only.
          </div>
        ) : (
          <div className="container max-w-7xl px-3 sm:px-4 py-6 sm:py-8 space-y-6">

            {/* Header */}
            <div className="flex items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2.5 mb-1">
                  <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-red-500/15 border border-red-500/20">
                    <Crown className="h-4 w-4 text-red-400" />
                  </div>
                  <h1 className="text-xl sm:text-2xl font-bold">Admin Panel</h1>
                </div>
                <p className="text-sm text-muted-foreground">
                  Manage users, roles and site access
                </p>
              </div>
              <Button
                variant="outline" size="sm"
                onClick={fetchData} disabled={loading}
                aria-label="Refresh users"
                className="gap-2 shrink-0"
              >
                <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
                <span className="hidden sm:inline">Refresh</span>
              </Button>
            </div>

            {/* Tab Navigation */}
            <div role="tablist" aria-label="Admin Panel sections" className="flex gap-1 border-b border-border/40 overflow-x-auto">
              {tabs.map((tab, index) => {
                const Icon = TAB_ICONS[tab.id];
                const selected = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    id={`admin-tab-${tab.id}`}
                    type="button"
                    role="tab"
                    data-tab={tab.id}
                    aria-selected={selected}
                    aria-controls="admin-tabpanel"
                    tabIndex={selected ? 0 : -1}
                    onClick={() => setActiveTab(tab.id)}
                    onKeyDown={e => onTabKeyDown(e, index)}
                    className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap px-3 sm:px-4 py-2.5 text-sm font-medium transition-colors border-b-2 -mb-px focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40 rounded-t-md ${
                      selected
                        ? 'border-brand-500 text-brand-400'
                        : 'border-transparent text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                    {tab.label}
                  </button>
                );
              })}
            </div>

            {/* Tab Content */}
            <div key={activeTab} id="admin-tabpanel" role="tabpanel" aria-labelledby={`admin-tab-${activeTab}`} tabIndex={0} className="focus:outline-none">
              {activeTab === 'overview' && overviewVariant === 'super' && <SuperAdminOverview role={currentUser.role} />}
              {activeTab === 'overview' && overviewVariant === 'standard' && (loading ? (
                <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
                  <Loader2 className="h-5 w-5 animate-spin" />
                  Loading…
                </div>
              ) : renderOverviewTab())}
              {activeTab === 'users'      && renderUsersTab()}
              {activeTab === 'siteAccess' && <GroundSiteAccessPanel users={users} showToast={showToast} />}
              {activeTab === 'system'     && isSuperAdminUser && renderSystemTab()}
            </div>
          </div>
        )}

        {/* Create User Modal */}
        <AnimatePresence>
          {canManage && isCreateOpen && (
            <CreateUserModal
              customRoles={customRoles}
              onClose={() => setIsCreateOpen(false)}
              onCreated={(user) => {
                setUsers(prev => [user, ...prev]);
                setIsCreateOpen(false);
                showToast(`User ${user.name} created successfully!`);
                fetchData(); // refresh stats
              }}
            />
          )}
        </AnimatePresence>

        {/* Edit User Drawer */}
        <AnimatePresence>
          {canManage && editingUser && (
            <EditUserDrawer
              user={editingUser}
              currentUserId={currentUserId}
              isSuperAdmin={isSuperAdminUser}
              onClose={() => setEditingUser(null)}
              onUpdated={(updated) => {
                setUsers(prev => prev.map(u => u._id === updated._id ? updated : u));
                setEditingUser(updated);
              }}
              showToast={showToast}
              customRoles={customRoles}
            />
          )}
        </AnimatePresence>
      </RoleGuard>

      <Toast toast={toast} />
    </MainLayout>
  );
}
