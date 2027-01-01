'use client';

/**
 * Admin Panel › Users: Create User modal, Edit User drawer and the page / SCADA module permission
 * grid they share. Both forms group their controls the same way:
 *   A. Account Information   B. Role   C. Page Permissions   D. SCADA Module Permissions
 * Requests, payloads, validation and defaults are those of the original Admin Panel forms:
 *   POST  /api/admin/users                    (create: role, customRoleId, permissions, subpagePermissions, profile)
 *   PATCH /api/admin/users/:id/profile        PATCH /api/admin/users/:id/role
 *   PATCH /api/admin/users/:id/custom-role    PATCH /api/admin/users/:id/permissions
 * Custom roles are no longer created in the Admin Panel; existing ones are shown and can still be
 * applied or removed, and nothing here replaces a user's custom role silently.
 */
import { useState } from 'react';
import { motion } from 'framer-motion';
import { RoleBadge } from '@/components/RoleBadge';
import { UserRole, PagePermission, ALL_ROLES, ALL_PAGES, ROLE_LABELS, PAGE_LABELS, SUBPAGE_DEFINITIONS } from '@/hooks/useRole';
import {
  PERMISSION_CATEGORIES, PAGE_CATALOGUE, MODULE_DESCRIPTIONS, SUBPAGE_LABELS, FULL_SCADA_MODULES, RETIRED_PERMISSIONS,
  PermissionSelection, togglePageSelection, toggleModuleSelection, setPageModules, roleDefaultSelection, customRoleSelection,
  effectivePages, effectiveSubpages,
} from '@/lib/modulePermissions';
import { API_BASE_URL } from '@/lib/config';
import { apiFetch } from '@/lib/apiFetch';
import type { AdminUser, DynamicRole } from '@/lib/adminPanel';
import {
  Users, AlertTriangle, CheckCircle, Loader2, Plus, X, Edit3, Key, Eye, EyeOff,
  Phone, Building2, MapPin, Briefcase, UserCheck, Check, Info, Shield, Tag, ChevronDown, ChevronUp,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { UserGroundSitesSection } from '@/components/admin/UserGroundSitesSection';

interface CreateForm {
  name: string;
  email: string;
  password: string;
  confirmPassword: string;
  role: UserRole;
  phone: string;
  department: string;
  village: string;
  project: string;
  /** Custom role slug ('' = none: the built-in role's preset). */
  customRole: string;
  permissions: PagePermission[];
  subpagePermissions: string[];
}

interface EditForm {
  name: string;
  phone: string;
  department: string;
  village: string;
  project: string;
  role: UserRole;
  permissions: PagePermission[];
  subpagePermissions: string[];
}

/** JSON request headers. apiFetch adds the Authorization header (current token, shared refresh on 401). */
const JSON_HEADERS = { 'Content-Type': 'application/json' };

const INPUT_CLASS = 'w-full h-9 rounded-lg border border-border/50 bg-secondary/20 px-3 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500/30';
const SELECT_CLASS = 'w-full h-9 rounded-lg border border-border/50 bg-background px-3 text-sm dark:[color-scheme:dark] focus:outline-none focus:ring-2 focus:ring-brand-500/30';

/** Section heading (A–D) shared by both forms. A plain function, not a component. */
function sectionHeading(id: 'account' | 'role' | 'pages' | 'scada', letter: string, title: string, hint?: string) {
  return (
    <div className="space-y-0.5" data-section={id}>
      <h3 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-foreground/80">
        <span className="flex h-5 w-5 items-center justify-center rounded bg-brand-500/15 text-[10px] text-brand-400" aria-hidden="true">{letter}</span>
        {title}
      </h3>
      {hint && <p className="text-[11px] text-muted-foreground">{hint}</p>}
    </div>
  );
}

// ─── Categorized Permission Grid ─────────────────────────────────────────────
//
// Pages are master switches; modules ('<page>.<module>', e.g. scada.controllers) are the screens
// under them. Categories, labels and descriptions come from lib/modulePermissions.ts, the same
// catalogue the backend enforces. A module only counts while its page is on.

/** Pages whose module list starts expanded (the rest collapse to keep the drawer short). */
const EXPANDED_BY_DEFAULT = new Set(['scada', 'reports']);

function CheckBox({ checked, small = false }: { checked: boolean; small?: boolean }) {
  const box = small ? 'h-3 w-3' : 'h-4 w-4';
  const tick = small ? 'h-2 w-2' : 'h-2.5 w-2.5';
  return (
    <span className={`flex ${box} shrink-0 items-center justify-center rounded border ${checked ? 'bg-brand-500 border-brand-500' : 'border-border/50'}`} aria-hidden="true">
      {checked && <Check className={`${tick} text-white`} />}
    </span>
  );
}

/**
 * scope 'pages': every page except SCADA (section C). scope 'scada': the SCADA page switch and its
 * modules only (section D). Omitted: everything. Each grid edits the same two lists, so the payload
 * is unchanged.
 */
export type PermissionScope = 'pages' | 'scada';

const isShownPage = (p: string) => !RETIRED_PERMISSIONS.includes(p);

export function CategorizedPermissionGrid({
  role,
  selected,
  selectedSubpages,
  onChange,
  disabled = false,
  canGrantSuperAdmin = false,
  scope,
}: {
  /** Role whose preset fills a page's modules when the page is switched on with none selected. */
  role: UserRole;
  selected: PagePermission[];
  selectedSubpages: string[];
  onChange: (perms: PagePermission[], subpages: string[]) => void;
  disabled?: boolean;
  canGrantSuperAdmin?: boolean;
  scope?: PermissionScope;
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(
    () => new Set(Object.keys(SUBPAGE_DEFINITIONS).filter(p => !EXPANDED_BY_DEFAULT.has(p))),
  );
  const sel: PermissionSelection = { pages: selected, subpages: selectedSubpages };
  const apply = (next: PermissionSelection) => onChange(next.pages as PagePermission[], next.subpages);
  const toggleCollapsed = (p: string) => setCollapsed(prev => {
    const next = new Set(prev);
    if (next.has(p)) next.delete(p); else next.add(p);
    return next;
  });
  const inScope = (p: string) => (scope === 'scada' ? p === 'scada' : scope === 'pages' ? p !== 'scada' : true);
  const showHeadings = scope !== 'scada';

  return (
    <div className="space-y-4" data-permission-grid={scope ?? 'all'}>
      {showHeadings && (role === 'admin' || role === 'super_admin') && (
        <p className="rounded-lg border border-sky-500/20 bg-sky-500/5 px-3 py-2 text-[11px] text-sky-400">
          Administrators bypass these switches while Admin Access Mode is &ldquo;Super&rdquo;; they apply in RBAC mode.
        </p>
      )}
      {PERMISSION_CATEGORIES.map(cat => {
        const pages = cat.pages.filter(p => (p !== 'super_admin' || canGrantSuperAdmin) && inScope(p) && !RETIRED_PERMISSIONS.includes(p));
        if (pages.length === 0) return null;
        return (
          <section key={cat.id} aria-labelledby={showHeadings ? `perm-cat-${cat.id}` : undefined} aria-label={showHeadings ? undefined : 'SCADA modules'} className="space-y-1.5">
            {showHeadings && (
              <div>
                <h4 id={`perm-cat-${cat.id}`} className="text-[11px] font-semibold uppercase tracking-wide text-foreground/80">{cat.label}</h4>
                <p className="text-[10px] text-muted-foreground/70">{cat.description}</p>
              </div>
            )}
            {pages.map(p => {
              const page = p as PagePermission;
              const pageOn = selected.includes(page);
              const isLocked = p === 'admin' || p === 'super_admin';
              const modules = (SUBPAGE_DEFINITIONS[p] || []).filter(k => !RETIRED_PERMISSIONS.includes(k));
              const isCollapsed = collapsed.has(p);
              const onCount = modules.filter(k => selectedSubpages.includes(k)).length;
              const info = PAGE_CATALOGUE[p];
              return (
                <div key={p} className={`rounded-lg border ${pageOn ? 'border-brand-500/40 bg-brand-500/5' : 'border-border/30 bg-secondary/10'}`}>
                  <div className="flex items-start gap-2 px-3 py-2">
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={pageOn}
                      data-page={p}
                      disabled={disabled || isLocked}
                      onClick={() => apply(togglePageSelection(sel, p, role))}
                      className={`flex flex-1 min-w-0 items-start gap-2 text-left text-xs ${disabled || isLocked ? 'opacity-50 cursor-not-allowed' : ''}`}
                    >
                      <span className="mt-0.5"><CheckBox checked={pageOn} /></span>
                      <span className="min-w-0">
                        <span className={`block font-medium ${pageOn ? 'text-foreground' : 'text-muted-foreground'}`}>{info?.label ?? PAGE_LABELS[page]}</span>
                        <span className="block text-[10px] text-muted-foreground/70">{info?.description}</span>
                      </span>
                    </button>
                    {modules.length > 0 && (
                      <button
                        type="button"
                        onClick={() => toggleCollapsed(p)}
                        aria-expanded={!isCollapsed}
                        aria-label={`${isCollapsed ? 'Show' : 'Hide'} ${info?.label ?? p} modules`}
                        className="flex items-center gap-1 rounded px-1 py-0.5 text-[10px] text-muted-foreground/70 hover:text-foreground transition-colors shrink-0"
                      >
                        {pageOn ? `${onCount}/${modules.length}` : 'off'}
                        {isCollapsed ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
                      </button>
                    )}
                  </div>

                  {modules.length > 0 && !isCollapsed && (
                    <div className="border-t border-border/20 px-3 py-2 space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="text-[10px] uppercase tracking-wide text-muted-foreground/60">Modules</span>
                        {pageOn && !disabled && (
                          <span className="flex gap-2">
                            <button type="button" onClick={() => apply(setPageModules(sel, p, true))} className="text-[10px] text-brand-400 hover:text-brand-300">All</button>
                            <button type="button" onClick={() => apply(setPageModules(sel, p, false))} className="text-[10px] text-brand-400 hover:text-brand-300">None</button>
                          </span>
                        )}
                      </div>
                      {modules.map(k => {
                        const moduleOn = pageOn && selectedSubpages.includes(k);
                        const moduleDisabled = disabled || !pageOn;
                        return (
                          <button
                            key={k}
                            type="button"
                            role="checkbox"
                            aria-checked={moduleOn}
                            data-module={k}
                            disabled={moduleDisabled}
                            onClick={() => apply(toggleModuleSelection(sel, k))}
                            title={pageOn ? undefined : `Turn on ${info?.label ?? p} first`}
                            className={`flex w-full items-start gap-2 rounded px-2 py-1.5 text-left text-[11px] border transition-colors ${
                              moduleOn ? 'border-brand-500/30 bg-brand-500/10 text-foreground' : 'border-border/20 bg-secondary/10 text-muted-foreground'
                            } ${moduleDisabled ? 'opacity-50 cursor-not-allowed' : 'hover:border-brand-500/30'}`}
                          >
                            <span className="mt-0.5"><CheckBox checked={moduleOn} small /></span>
                            <span className="min-w-0">
                              <span className="block font-medium">{SUBPAGE_LABELS[k] ?? k}</span>
                              {MODULE_DESCRIPTIONS[k] && <span className="block text-[10px] text-muted-foreground/70">{MODULE_DESCRIPTIONS[k]}</span>}
                            </span>
                          </button>
                        );
                      })}
                      {!pageOn && (
                        <p className="text-[10px] text-muted-foreground/60">Turn on {info?.label ?? p} to grant these modules.</p>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}

// ─── Create User Modal ────────────────────────────────────────────────────────

/** Same members, any order. */
const sameMembers = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every(x => b.includes(x));

export function CreateUserModal({
  onClose,
  onCreated,
  customRoles,
}: {
  onClose: () => void;
  onCreated: (user: AdminUser) => void;
  /** Existing custom (non-system) roles offered in the "Custom role (screen access)" dropdown. */
  customRoles: DynamicRole[];
}) {
  const [form, setForm] = useState<CreateForm>({
    name: '', email: '', password: '', confirmPassword: '',
    role: 'ews',
    phone: '', department: '', village: '', project: '',
    customRole: '',
    permissions: roleDefaultSelection('ews').pages as PagePermission[],
    subpagePermissions: roleDefaultSelection('ews').subpages,
  });
  const [showPass, setShowPass] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [step, setStep] = useState<1 | 2>(1);

  const setField = (key: keyof CreateForm, val: string) => {
    setForm(f => ({ ...f, [key]: val }));
  };

  /**
   * The toggles a role choice sets: the custom role's matrix over the built-in role's preset (what
   * the API stores for a user who follows that custom role), or the built-in preset.
   */
  const accessFor = (role: UserRole, customRoleSlug: string): PermissionSelection => {
    const custom = customRoleSlug ? customRoles.find(r => r.slug === customRoleSlug) : undefined;
    return custom ? customRoleSelection(role, custom.permissions) : roleDefaultSelection(role);
  };

  const applyAccess = (role: UserRole, customRoleSlug: string) => {
    const access = accessFor(role, customRoleSlug);
    setForm(f => ({
      ...f,
      role,
      customRole: customRoleSlug,
      permissions: access.pages as PagePermission[],
      subpagePermissions: access.subpages,
    }));
  };

  const handleRoleChange = (role: UserRole) => applyAccess(role, form.customRole);
  const handleCustomRoleChange = (slug: string) => applyAccess(form.role, slug);

  const selectedCustomRole = customRoles.find(r => r.slug === form.customRole);
  const roleAccess = accessFor(form.role, form.customRole);
  /** Toggles changed after picking the role: the user is created with a per-user override. */
  const editedByHand = !sameMembers(form.permissions, roleAccess.pages) || !sameMembers(form.subpagePermissions, roleAccess.subpages);
  const setAccess = (perms: PagePermission[], subpages: string[]) => setForm(f => ({ ...f, permissions: perms, subpagePermissions: subpages }));

  const validateStep1 = () => {
    if (!form.name.trim()) return 'Name is required';
    if (!form.email.trim()) return 'Email is required';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email)) return 'Invalid email format';
    if (!form.password) return 'Password is required';
    if (form.password.length < 6) return 'Password must be at least 6 characters';
    if (form.password !== form.confirmPassword) return 'Passwords do not match';
    return '';
  };

  const handleNext = () => {
    const err = validateStep1();
    if (err) { setError(err); return; }
    setError('');
    setStep(2);
  };

  const handleSubmit = async () => {
    if (loading) return;
    setLoading(true);
    setError('');
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/admin/users`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          name: form.name.trim(),
          email: form.email.trim(),
          password: form.password,
          role: form.role,
          // The API assigns the custom role and applies its page / module matrix (as Edit User does).
          customRoleId: selectedCustomRole?._id || undefined,
          permissions: form.permissions,
          subpagePermissions: form.subpagePermissions,
          phone: form.phone.trim() || undefined,
          department: form.department.trim() || undefined,
          village: form.village.trim() || undefined,
          project: form.project.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || data.error || 'Failed to create user');
      onCreated(data.user);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to create user');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="create-user-title">
      <motion.div
        className="absolute inset-0 bg-background/80 backdrop-blur-md"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        onClick={onClose}
      />
      <motion.div
        initial={{ opacity: 0, scale: 0.96, y: 16 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.96, y: 16 }}
        className="relative z-10 w-full max-w-lg bg-background border border-border/50 rounded-2xl shadow-2xl overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between p-5 border-b border-border/40">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-500/15">
              <Plus className="h-4 w-4 text-brand-400" />
            </div>
            <div>
              <h2 id="create-user-title" className="text-base font-semibold">Create New User</h2>
              <p className="text-xs text-muted-foreground">Step {step} of 2 — {step === 1 ? 'Account Information' : 'Role & Permissions'}</p>
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-lg p-1.5 text-muted-foreground hover:bg-secondary/50 hover:text-foreground transition-colors">
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Step indicator */}
        <div className="flex">
          {[1, 2].map(s => (
            <div key={s} className={`h-1 flex-1 transition-colors ${s <= step ? 'bg-brand-500' : 'bg-border/30'}`} />
          ))}
        </div>

        <div className="p-5 space-y-5 max-h-[70vh] overflow-y-auto">
          {error && (
            <div role="alert" data-testid="create-user-error" className="flex items-center gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-400">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              {error}
            </div>
          )}

          {step === 1 ? (
            <div className="space-y-3">
              {sectionHeading('account', 'A', 'Account Information')}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="create-name" className="block text-xs font-medium text-muted-foreground mb-1.5">Full Name *</label>
                  <input id="create-name" type="text" value={form.name} onChange={e => setField('name', e.target.value)} placeholder="e.g. Ahmed Khan" className={INPUT_CLASS} />
                </div>
                <div>
                  <label htmlFor="create-email" className="block text-xs font-medium text-muted-foreground mb-1.5">Email Address *</label>
                  <input id="create-email" type="email" value={form.email} onChange={e => setField('email', e.target.value)} placeholder="user@example.com" className={INPUT_CLASS} />
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="create-password" className="block text-xs font-medium text-muted-foreground mb-1.5">Password *</label>
                  <div className="relative">
                    <input
                      id="create-password"
                      type={showPass ? 'text' : 'password'}
                      value={form.password}
                      onChange={e => setField('password', e.target.value)}
                      placeholder="Min. 6 characters"
                      className={`${INPUT_CLASS} pr-9`}
                    />
                    <button type="button" onClick={() => setShowPass(!showPass)} aria-label={showPass ? 'Hide password' : 'Show password'} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground">
                      {showPass ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                </div>
                <div>
                  <label htmlFor="create-confirm" className="block text-xs font-medium text-muted-foreground mb-1.5">Confirm Password *</label>
                  <input id="create-confirm" type="password" value={form.confirmPassword} onChange={e => setField('confirmPassword', e.target.value)} placeholder="Re-enter password" className={INPUT_CLASS} />
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="create-phone" className="block text-xs font-medium text-muted-foreground mb-1.5">Phone</label>
                  <input id="create-phone" type="tel" value={form.phone} onChange={e => setField('phone', e.target.value)} placeholder="+92 300 0000000" className={INPUT_CLASS} />
                </div>
                <div>
                  <label htmlFor="create-department" className="block text-xs font-medium text-muted-foreground mb-1.5">Department</label>
                  <input id="create-department" type="text" value={form.department} onChange={e => setField('department', e.target.value)} placeholder="e.g. Engineering" className={INPUT_CLASS} />
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="create-village" className="block text-xs font-medium text-muted-foreground mb-1.5">Village</label>
                  <input id="create-village" type="text" value={form.village} onChange={e => setField('village', e.target.value)} placeholder="e.g. Lahore" className={INPUT_CLASS} />
                </div>
                <div>
                  <label htmlFor="create-project" className="block text-xs font-medium text-muted-foreground mb-1.5">Project Name</label>
                  <input id="create-project" type="text" value={form.project} onChange={e => setField('project', e.target.value)} placeholder="e.g. OMS Project A" className={INPUT_CLASS} />
                </div>
              </div>
            </div>
          ) : (
            <>
              <div className="space-y-3">
                {sectionHeading('role', 'B', 'Role', 'The role decides what this user may change; it also presets the permissions below.')}
                <div>
                  <label htmlFor="create-role" className="block text-xs font-medium text-muted-foreground mb-1.5">Assign Role *</label>
                  <select id="create-role" value={form.role} onChange={e => handleRoleChange(e.target.value as UserRole)} className={SELECT_CLASS}>
                    {ALL_ROLES.map(r => (
                      <option key={r} value={r}>{ROLE_LABELS[r]}</option>
                    ))}
                  </select>
                </div>
                {customRoles.length > 0 && (
                  <div className="space-y-1.5" data-create-custom-role>
                    <label htmlFor="create-custom-role" className="block text-xs font-medium text-muted-foreground">Custom role (screen access)</label>
                    <select id="create-custom-role" value={form.customRole} onChange={e => handleCustomRoleChange(e.target.value)} className={SELECT_CLASS}>
                      <option value="">None: {ROLE_LABELS[form.role] ?? form.role} defaults</option>
                      {customRoles.map(r => (
                        <option key={r.slug} value={r.slug}>{r.name}</option>
                      ))}
                    </select>
                    <p className="text-[11px] text-muted-foreground">
                      Optional. An existing custom role&apos;s matrix sets which pages and SCADA modules this user can open, and fills the toggles below. The role above still decides what they can change.
                    </p>
                  </div>
                )}
              </div>

              <div className="space-y-2">
                {sectionHeading('pages', 'C', 'Page Permissions',
                  `Preset from ${selectedCustomRole ? `custom role ${selectedCustomRole.name}` : 'the role'} · customizable`)}
                {editedByHand && (
                  <p className="text-[11px] text-amber-500" data-create-override-note>
                    Edited by hand: this user gets these toggles and will not follow later changes to {selectedCustomRole ? `the ${selectedCustomRole.name} role` : 'the role preset'}.
                  </p>
                )}
                <CategorizedPermissionGrid
                  role={form.role}
                  selected={form.permissions}
                  selectedSubpages={form.subpagePermissions}
                  onChange={setAccess}
                  scope="pages"
                />
              </div>

              <div className="space-y-2">
                {sectionHeading('scada', 'D', 'SCADA Module Permissions', 'Turn SCADA on, then choose the SCADA screens this user can open.')}
                <CategorizedPermissionGrid
                  role={form.role}
                  selected={form.permissions}
                  selectedSubpages={form.subpagePermissions}
                  onChange={setAccess}
                  scope="scada"
                />
              </div>
            </>
          )}
        </div>

        <div className="flex items-center justify-between gap-3 p-5 border-t border-border/40">
          {step === 2 ? (
            <Button variant="ghost" size="sm" onClick={() => setStep(1)}>
              ← Back
            </Button>
          ) : (
            <Button variant="ghost" size="sm" onClick={onClose}>
              Cancel
            </Button>
          )}
          {step === 1 ? (
            <Button size="sm" onClick={handleNext} className="btn-primary bg-brand-500 hover:bg-brand-600 text-white px-6">
              Next →
            </Button>
          ) : (
            <Button size="sm" onClick={handleSubmit} disabled={loading} className="btn-primary bg-brand-500 hover:bg-brand-600 text-white px-6 gap-2">
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <UserCheck className="h-4 w-4" />}
              Create User
            </Button>
          )}
        </div>
      </motion.div>
    </div>
  );
}

// ─── Edit User Drawer ─────────────────────────────────────────────────────────

export function EditUserDrawer({
  user: targetUser,
  currentUserId,
  isSuperAdmin,
  onClose,
  onUpdated,
  showToast,
  customRoles,
}: {
  user: AdminUser;
  currentUserId: string | undefined;
  /** The signed-in user's stored role is exactly super_admin. */
  isSuperAdmin: boolean;
  onClose: () => void;
  onUpdated: (updated: AdminUser) => void;
  showToast: (msg: string, type?: 'success' | 'error') => void;
  /** Existing custom (non-system) roles that can be assigned. */
  customRoles: DynamicRole[];
}) {
  const [form, setForm] = useState<EditForm>({
    name: targetUser.name,
    phone: targetUser.phone || '',
    department: targetUser.department || '',
    village: targetUser.village || '',
    project: targetUser.project || '',
    role: targetUser.role,
    // Start from the access in effect (role defaults for empty / legacy lists), so saving keeps it.
    permissions: effectivePages(targetUser) as PagePermission[],
    subpagePermissions: effectiveSubpages(targetUser),
  });
  const [saving, setSaving] = useState(false);
  const [customRoleSel, setCustomRoleSel] = useState<string>(targetUser.customRole ?? '');
  const customRoleName = targetUser.customRole ? (customRoles.find(r => r.slug === targetUser.customRole)?.name ?? targetUser.customRole) : null;
  /** The user's custom role is not in the list (deleted, or a system role): still shown, never dropped silently. */
  const customRoleMissing = !!targetUser.customRole && !customRoles.some(r => r.slug === targetUser.customRole);
  const [activeSection, setActiveSection] = useState<'profile' | 'role' | 'permissions' | 'groundSites'>('profile');

  const isProtected = !isSuperAdmin && (targetUser.role === 'admin' || targetUser.role === 'super_admin');
  const isSelf = targetUser._id === currentUserId;
  const setAccess = (perms: PagePermission[], subpages: string[]) => setForm(f => ({ ...f, permissions: perms, subpagePermissions: subpages }));

  const handleRoleChange = (role: UserRole) => {
    const preset = roleDefaultSelection(role);
    setForm(f => ({
      ...f,
      role,
      permissions: preset.pages as PagePermission[],
      subpagePermissions: preset.subpages,
    }));
  };

  const saveProfile = async () => {
    setSaving(true);
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/admin/users/${targetUser._id}/profile`, {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          name: form.name.trim(),
          phone: form.phone.trim() || undefined,
          department: form.department.trim() || undefined,
          village: form.village.trim() || undefined,
          project: form.project.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || data.error);
      onUpdated({ ...targetUser, ...data.user });
      showToast('Profile updated');
    } catch (e: unknown) {
      showToast(e instanceof Error ? e.message : 'Failed to update profile', 'error');
    } finally {
      setSaving(false);
    }
  };

  const saveRole = async () => {
    setSaving(true);
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/admin/users/${targetUser._id}/role`, {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({ role: form.role, resetPermissions: true }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || data.error);
      const updated: AdminUser = { ...targetUser, ...data.user };
      setForm(f => ({ ...f, permissions: effectivePages(updated) as PagePermission[], subpagePermissions: effectiveSubpages(updated) }));
      onUpdated(updated);
      showToast(`Role updated to ${ROLE_LABELS[form.role]}`);
    } catch (e: unknown) {
      showToast(e instanceof Error ? e.message : 'Failed to update role', 'error');
    } finally {
      setSaving(false);
    }
  };

  // Custom role: its matrix sets pages and modules (the base role still decides what the user may do).
  // Re-applying the same role drops a per-user override.
  const saveCustomRole = async () => {
    setSaving(true);
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/admin/users/${targetUser._id}/custom-role`, {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({ customRole: customRoleSel || null }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || data.error);
      const updated: AdminUser = { ...targetUser, ...data.user };
      setForm(f => ({ ...f, permissions: effectivePages(updated) as PagePermission[], subpagePermissions: effectiveSubpages(updated) }));
      onUpdated(updated);
      showToast(customRoleSel ? 'Custom role applied' : 'Custom role removed');
    } catch (e: unknown) {
      showToast(e instanceof Error ? e.message : 'Failed to update custom role', 'error');
    } finally {
      setSaving(false);
    }
  };

  const savePermissions = async () => {
    setSaving(true);
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/admin/users/${targetUser._id}/permissions`, {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({ permissions: form.permissions, subpagePermissions: form.subpagePermissions }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || data.error);
      onUpdated({ ...targetUser, ...data.user });
      showToast('Permissions updated');
    } catch (e: unknown) {
      showToast(e instanceof Error ? e.message : 'Failed to update permissions', 'error');
    } finally {
      setSaving(false);
    }
  };

  const sections = [
    { id: 'profile' as const, label: 'Account', icon: Edit3 },
    { id: 'role' as const, label: 'Role', icon: Key },
    { id: 'permissions' as const, label: 'Permissions', icon: Shield },
    { id: 'groundSites' as const, label: 'Ground Sites', icon: MapPin },
  ];

  return (
    <div className="fixed inset-0 z-50 flex" role="dialog" aria-modal="true" aria-label={`Edit ${targetUser.name}`}>
      <motion.div
        className="absolute inset-0 bg-background/60 backdrop-blur-sm"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        onClick={onClose}
      />
      <motion.div
        initial={{ x: '100%' }}
        animate={{ x: 0 }}
        exit={{ x: '100%' }}
        transition={{ type: 'spring', damping: 30, stiffness: 300 }}
        className="relative ml-auto w-full max-w-md h-full bg-background border-l border-border/50 shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between p-5 border-b border-border/40 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 shrink-0 rounded-full bg-gradient-to-br from-brand-500/30 to-purple-500/30 flex items-center justify-center text-sm font-bold">
              {targetUser.name.charAt(0).toUpperCase()}
            </div>
            <div className="min-w-0">
              <p className="font-semibold text-sm truncate">{targetUser.name}</p>
              <p className="text-xs text-muted-foreground truncate">{targetUser.email}</p>
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-lg p-1.5 text-muted-foreground hover:bg-secondary/50 hover:text-foreground transition-colors">
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Section Tabs */}
        <div className="flex border-b border-border/40 shrink-0">
          {sections.map(s => {
            const Icon = s.icon;
            return (
              <button
                key={s.id}
                type="button"
                aria-pressed={activeSection === s.id}
                data-drawer-section={s.id}
                onClick={() => setActiveSection(s.id)}
                className={`flex-1 flex items-center justify-center gap-1.5 py-3 text-xs font-medium transition-colors border-b-2 ${
                  activeSection === s.id
                    ? 'border-brand-500 text-brand-400'
                    : 'border-transparent text-muted-foreground hover:text-foreground'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {s.label}
              </button>
            );
          })}
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {activeSection === 'profile' && (
            <>
              {sectionHeading('account', 'A', 'Account Information', targetUser.email)}
              <div className="grid grid-cols-1 gap-3">
                {[
                  { key: 'name', label: 'Full Name', icon: Users, placeholder: 'Full name' },
                  { key: 'phone', label: 'Phone', icon: Phone, placeholder: '+92 300 0000000' },
                  { key: 'department', label: 'Department', icon: Briefcase, placeholder: 'e.g. Engineering' },
                  { key: 'village', label: 'Village', icon: MapPin, placeholder: 'e.g. Lahore' },
                  { key: 'project', label: 'Project Name', icon: Building2, placeholder: 'e.g. OMS Project A' },
                ].map(({ key, label, placeholder }) => (
                  <div key={key}>
                    <label htmlFor={`edit-${key}`} className="block text-xs font-medium text-muted-foreground mb-1.5">{label}</label>
                    <input
                      id={`edit-${key}`}
                      type="text"
                      value={form[key as keyof EditForm] as string}
                      onChange={e => setForm(f => ({ ...f, [key]: e.target.value }))}
                      placeholder={placeholder}
                      className={INPUT_CLASS}
                    />
                  </div>
                ))}
              </div>
              <Button
                size="sm"
                onClick={saveProfile}
                disabled={saving}
                className="w-full btn-primary bg-brand-500 hover:bg-brand-600 text-white gap-2"
              >
                {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle className="h-4 w-4" />}
                Save Profile
              </Button>
            </>
          )}

          {activeSection === 'role' && (
            <>
              {sectionHeading('role', 'B', 'Role')}
              <div className="rounded-xl border border-border/40 bg-secondary/10 p-3">
                <div className="flex items-center gap-2 mb-1">
                  <span className="text-xs font-medium text-muted-foreground">Current Role</span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <RoleBadge role={targetUser.role} size="md" showFull />
                  {customRoleName && (
                    <span className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] bg-indigo-500/10 text-indigo-400 border border-indigo-500/20">
                      <Tag className="h-2.5 w-2.5" aria-hidden="true" />
                      {customRoleName}
                    </span>
                  )}
                </div>
              </div>

              {!isProtected && !isSelf && (
                <>
                  <div>
                    <label htmlFor="edit-role" className="block text-xs font-medium text-muted-foreground mb-1.5">Change Role</label>
                    <select id="edit-role" value={form.role} onChange={e => handleRoleChange(e.target.value as UserRole)} className={SELECT_CLASS}>
                      {!ALL_ROLES.includes(targetUser.role) && <option value={targetUser.role} disabled>{ROLE_LABELS[targetUser.role] ?? targetUser.role}</option>}
                      {ALL_ROLES.map(r => (
                        <option key={r} value={r}>{ROLE_LABELS[r]}</option>
                      ))}
                    </select>
                  </div>
                  <div className="rounded-lg border border-amber-500/20 bg-amber-500/5 px-3 py-2 flex items-start gap-2 text-xs text-amber-400">
                    <Info className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                    Changing the role will reset permissions to the new role&apos;s defaults{targetUser.customRole ? ' (this user keeps their custom role\u2019s screens)' : ''}.
                  </div>
                  <Button
                    size="sm"
                    onClick={saveRole}
                    disabled={saving || form.role === targetUser.role}
                    className="w-full btn-primary bg-brand-500 hover:bg-brand-600 text-white gap-2"
                  >
                    {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Key className="h-4 w-4" />}
                    Update Role
                  </Button>
                </>
              )}

              {!isProtected && (customRoles.length > 0 || !!targetUser.customRole) && (
                <div className="space-y-2 rounded-xl border border-border/40 bg-secondary/10 p-3" data-custom-role>
                  <label htmlFor="custom-role" className="block text-xs font-medium text-muted-foreground">Custom role (screen access)</label>
                  <select id="custom-role" value={customRoleSel} onChange={e => setCustomRoleSel(e.target.value)} className={SELECT_CLASS}>
                    <option value="">None: {ROLE_LABELS[targetUser.role] ?? targetUser.role} defaults</option>
                    {customRoleMissing && targetUser.customRole && <option value={targetUser.customRole}>{customRoleName}</option>}
                    {customRoles.map(r => (
                      <option key={r.slug} value={r.slug}>{r.name}</option>
                    ))}
                  </select>
                  <p className="text-[11px] text-muted-foreground">
                    The custom role&apos;s matrix sets which pages and SCADA modules this user can open. The role above still decides what they can change.
                  </p>
                  <Button
                    size="sm"
                    onClick={saveCustomRole}
                    disabled={saving || (customRoleSel === (targetUser.customRole ?? '') && !(targetUser.customRole && targetUser.permissionsOverride))}
                    className="w-full gap-2"
                    variant="outline"
                  >
                    {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Tag className="h-4 w-4" />}
                    {customRoleSel && customRoleSel === targetUser.customRole ? 'Re-apply custom role' : customRoleSel ? 'Apply custom role' : 'Remove custom role'}
                  </Button>
                </div>
              )}

              {(isProtected || isSelf) && (
                <p className="text-xs text-muted-foreground text-center">
                  {isProtected ? 'This account\'s role cannot be changed.' : 'Cannot change your own role.'}
                </p>
              )}
            </>
          )}

          {activeSection === 'permissions' && (
            <>
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-muted-foreground">
                  {form.permissions.filter(isShownPage).length} of {ALL_PAGES.filter(isShownPage).length} pages · {FULL_SCADA_MODULES.filter(k => form.permissions.includes('scada') && form.subpagePermissions.includes(k)).length} of {FULL_SCADA_MODULES.length} SCADA modules
                </span>
                <button
                  type="button"
                  disabled={isProtected}
                  onClick={() => setForm(f => {
                    const preset = roleDefaultSelection(f.role);
                    return { ...f, permissions: preset.pages as PagePermission[], subpagePermissions: preset.subpages };
                  })}
                  className="text-xs text-brand-400 hover:text-brand-300 transition-colors disabled:opacity-50"
                >
                  Reset to role defaults
                </button>
              </div>
              {customRoleName && (
                <div className="rounded-lg border border-sky-500/20 bg-sky-500/5 px-3 py-2 flex items-start gap-2 text-xs text-sky-400">
                  <Info className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                  {targetUser.permissionsOverride
                    ? <span>Set by hand: changes to the custom role &ldquo;{customRoleName}&rdquo; no longer reach this user. Re-apply the role under Role to follow it again.</span>
                    : <span>Follows the custom role &ldquo;{customRoleName}&rdquo;. Saving here overrides it for this user.</span>}
                </div>
              )}
              {!targetUser.subpagePermissionsExplicit && (
                <div className="rounded-lg border border-amber-500/20 bg-amber-500/5 px-3 py-2 flex items-start gap-2 text-xs text-amber-400">
                  <Info className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                  This account predates per-module permissions. The switches show its current access; saving stores them as an explicit list.
                </div>
              )}
              {sectionHeading('pages', 'C', 'Page Permissions')}
              <CategorizedPermissionGrid
                role={form.role}
                selected={form.permissions}
                selectedSubpages={form.subpagePermissions}
                onChange={setAccess}
                disabled={isProtected}
                canGrantSuperAdmin={isSuperAdmin}
                scope="pages"
              />
              {sectionHeading('scada', 'D', 'SCADA Module Permissions')}
              <CategorizedPermissionGrid
                role={form.role}
                selected={form.permissions}
                selectedSubpages={form.subpagePermissions}
                onChange={setAccess}
                disabled={isProtected}
                canGrantSuperAdmin={isSuperAdmin}
                scope="scada"
              />
              {!isProtected && (
                <Button
                  size="sm"
                  onClick={savePermissions}
                  disabled={saving}
                  className="w-full btn-primary bg-brand-500 hover:bg-brand-600 text-white gap-2"
                >
                  {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Shield className="h-4 w-4" />}
                  Save Permissions
                </Button>
              )}
            </>
          )}

          {activeSection === 'groundSites' && (
            <UserGroundSitesSection userId={targetUser._id} role={targetUser.role} showToast={showToast} />
          )}
        </div>
      </motion.div>
    </div>
  );
}
