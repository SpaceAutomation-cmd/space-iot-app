/**
 * Page and module permissions: catalogue, role presets and the access resolver.
 *
 * Pure (no imports) so that both packages and their tests can load it. The shared section below is
 * duplicated verbatim in frontend/src/lib/modulePermissions.ts; frontend/tests/modulePermissions
 * .test.mjs fails if the two ever disagree.
 *
 * Model
 * - `permissions` holds page keys (dashboard, scada, reports, ...). A page key opens that page and
 *   is the parent switch of its modules.
 * - `subpagePermissions` holds module keys '<page>.<module>' (scada.controllers, reports.controllers,
 *   ...). A module is available only while its parent page is on.
 * - `subpagePermissionsExplicit`:
 *     true:  the stored module keys are the complete grant list (users created or saved since module
 *            permissions exist). A module that is not listed is OFF: its screen and its API are
 *            refused even while the parent page is on.
 *     false: legacy document that was never saved with module permissions. Per page: the stored keys
 *            of that page if it has any, otherwise every module of the page (the old "empty =
 *            unrestricted" rule, applied per page). Legacy users who had SCADA keep every SCADA screen.
 * - `subpagePermissionsVersion`: the module catalogue version (SUBPAGE_CATALOGUE_VERSION) the list was
 *   last saved at. A module added later (scada.ground_calibration, version 2) follows the role default
 *   until an admin, a role matrix or a preset saves the list again; then the saved ON / OFF is obeyed.
 * - admin / super_admin bypass every check while the system's admin access mode is 'super' (the
 *   default), as they always have for pages; in 'rbac' mode they follow their own permissions.
 *   Single-user system mode opens everything, as the frontend does.
 */

// ─── Shared with frontend/src/lib/modulePermissions.ts (keep identical) ───────────────────────

export const ALL_PAGES: readonly string[] = [
  'dashboard', 'devices', 'scada', 'oms', 'reports',
  'tickets', 'documents', 'billing_view', 'admin', 'super_admin', 'console',
];

/** Page permissions a NEW user of each role gets (also the fallback for empty / legacy lists). */
export const ROLE_DEFAULT_PAGES: Readonly<Record<string, readonly string[]>> = {
  super_admin:           ['dashboard', 'devices', 'scada', 'oms', 'reports', 'tickets', 'documents', 'billing_view', 'admin', 'super_admin', 'console'],
  admin:                 ['dashboard', 'devices', 'scada', 'oms', 'reports', 'tickets', 'documents', 'billing_view', 'admin', 'console'],
  ews:                   ['dashboard', 'devices', 'scada', 'console'],
  ows:                   ['dashboard', 'devices', 'scada', 'oms', 'console'],
  wua:                   ['dashboard', 'oms', 'reports'],
  survey:                ['dashboard', 'tickets'],
  executive_mechanic:    ['dashboard', 'tickets'],
  executive_electrical:  ['dashboard', 'tickets'],
  executive_civil:       ['dashboard', 'tickets'],
  supervisor:            ['dashboard', 'devices', 'scada', 'oms', 'tickets', 'console'],
  quality_assurance:     ['dashboard', 'tickets', 'oms', 'reports'],
  // Legacy aliases
  engineer:              ['dashboard', 'devices', 'scada', 'oms', 'reports', 'console'],
  operator:              ['dashboard', 'reports'],
};

/** Module keys per parent page, in display order. */
export const SUBPAGE_DEFINITIONS: Readonly<Record<string, readonly string[]>> = {
  admin:   ['admin.users', 'admin.roles', 'admin.teams', 'admin.system', 'admin.infrastructure', 'admin.activity'],
  scada:   ['scada.controllers', 'scada.hierarchy', 'scada.provisioning', 'scada.ground_monitoring', 'scada.ground_calibration'],
  reports: ['reports.controllers', 'reports.ground_monitoring', 'reports.pump', 'reports.electrical', 'reports.oms', 'reports.rssi'],
  devices: ['devices.lorawan', 'devices.wifi', 'devices.gsm', 'devices.bluetooth', 'devices.esp32'],
};

export const ALL_SUBPAGES: readonly string[] = Object.values(SUBPAGE_DEFINITIONS).flat();

export const SUBPAGE_LABELS: Readonly<Record<string, string>> = {
  'admin.users':             'Users',
  'admin.roles':             'Roles',
  'admin.teams':             'Teams',
  'admin.system':            'System',
  'admin.infrastructure':    'Infrastructure',
  'admin.activity':          'Activity Log',
  'scada.controllers':       '4G Controllers',
  'scada.hierarchy':         'Projects & Sites',
  'scada.provisioning':      'Fleet Provisioning',
  'scada.ground_monitoring': 'Ground Monitoring',
  'scada.ground_calibration': 'Ground Monitoring Calibration',
  'reports.controllers':     '4G Controller Reports',
  'reports.ground_monitoring': 'Groundwater Monitoring Reports',
  'reports.pump':            'Pump Reports',
  'reports.electrical':      'Electrical',
  'reports.oms':             'OMS Maintenance',
  'reports.rssi':            'RSSI / TTN',
  'devices.lorawan':         'LoRaWAN',
  'devices.wifi':            'Wi-Fi',
  'devices.gsm':             'GSM',
  'devices.bluetooth':       'Bluetooth',
  'devices.esp32':           'ESP32',
};

/** Every SCADA module: administrators and engineers. */
export const FULL_SCADA_MODULES: readonly string[] = SUBPAGE_DEFINITIONS.scada;
/** View modules: every other role (takes effect only while the role also has the SCADA page). */
export const VIEW_SCADA_MODULES: readonly string[] = ['scada.controllers', 'scada.ground_monitoring'];

/**
 * SCADA modules a NEW user gets, per role; roles not listed get VIEW_SCADA_MODULES. Operators also get
 * Ground Monitoring Calibration; every other non-admin role is view only until an admin grants it.
 */
export const ROLE_DEFAULT_SCADA_MODULES: Readonly<Record<string, readonly string[]>> = {
  super_admin: FULL_SCADA_MODULES,
  admin:       FULL_SCADA_MODULES,
  engineer:    FULL_SCADA_MODULES,
  operator:    [...VIEW_SCADA_MODULES, 'scada.ground_calibration'],
};

/**
 * Modules that are a permission inside another module's screen, not a screen of their own (no route,
 * no navigation entry): module -> the module whose screen it acts in. It takes effect only together
 * with that module (scada.ground_calibration: the Site Calibration tab of Ground Monitoring).
 */
export const ACTION_MODULES: Readonly<Record<string, string>> = {
  'scada.ground_calibration': 'scada.ground_monitoring',
};

/**
 * Module catalogue version. A module added in version N (SUBPAGE_ADDED_IN; unlisted = 1) follows the
 * user's role default (defaultSubpagesForRole) until the user's module list is saved at version N or
 * later (User.subpagePermissionsVersion; missing = 1). From then on the saved list decides it, ON or
 * OFF, like every other module. So accounts saved before a module existed neither lose nor gain access
 * by surprise, and an admin's explicit choice is always obeyed.
 */
export const SUBPAGE_CATALOGUE_VERSION = 2;
export const SUBPAGE_ADDED_IN: Readonly<Record<string, number>> = {
  'scada.ground_calibration': 2,
};

/**
 * Modules outside SCADA that a NEW user gets only with one of ENGINEERING_DEFAULT_ROLES (an admin
 * can grant them to anyone). Legacy users keep the per-page rule of effectiveSubpages.
 */
export const ENGINEERING_DEFAULT_MODULES: readonly string[] = ['reports.ground_monitoring'];
export const ENGINEERING_DEFAULT_ROLES: readonly string[] = ['super_admin', 'admin', 'engineer'];

/**
 * Module keys a NEW user of `role` gets: every report tab, device protocol and admin section (all of
 * them were open to new users before modules existed, so this is unchanged) except the
 * engineering-only ones for other roles, plus the role's SCADA modules.
 */
export function defaultSubpagesForRole(role: string | null | undefined): string[] {
  const scada = ROLE_DEFAULT_SCADA_MODULES[role ?? ''] ?? VIEW_SCADA_MODULES;
  const engineering = ENGINEERING_DEFAULT_ROLES.includes(role ?? '');
  return ALL_SUBPAGES.filter((k) => (k.startsWith('scada.')
    ? scada.includes(k)
    : engineering || !ENGINEERING_DEFAULT_MODULES.includes(k)));
}

export interface PermissionSubject {
  role?: string | null;
  permissions?: readonly string[] | null;
  subpagePermissions?: readonly string[] | null;
  subpagePermissionsExplicit?: boolean | null;
  /** SUBPAGE_CATALOGUE_VERSION the module list was last saved at (missing = 1). */
  subpagePermissionsVersion?: number | null;
}

export interface PermissionContext {
  /** SystemConfig.adminAccessMode. Anything but 'rbac' counts as 'super' (the default). */
  adminAccessMode?: string | null;
  /** SystemConfig.mode. 'single' opens everything. */
  systemMode?: string | null;
}

export const isKnownSubpage = (key: unknown): key is string => typeof key === 'string' && ALL_SUBPAGES.includes(key);

/** 'scada.controllers' -> 'scada'. */
export const parentPageOf = (key: string): string => key.split('.')[0];

/** Single-user mode, or admin / super_admin while the admin access mode is 'super'. */
export function bypassesPermissions(user: PermissionSubject, ctx: PermissionContext = {}): boolean {
  if (ctx.systemMode === 'single') return true;
  return (user.role === 'admin' || user.role === 'super_admin') && ctx.adminAccessMode !== 'rbac';
}

/** Page keys in effect: the stored list, or the role's defaults for an empty list or a legacy ['dashboard']-only one. */
export function effectivePages(user: PermissionSubject): string[] {
  const stored = Array.isArray(user.permissions) ? user.permissions.filter((p) => typeof p === 'string') : [];
  const defaults = ROLE_DEFAULT_PAGES[user.role ?? ''] ?? [];
  const legacyDashboardOnly = stored.length === 1 && stored[0] === 'dashboard' && defaults.length > 1;
  return stored.length === 0 || legacyDashboardOnly ? [...defaults] : [...stored];
}

/**
 * Module keys in effect (see the model at the top). Unknown keys are ignored; catalogue order. A module
 * newer than the user's saved list follows the role default (SUBPAGE_CATALOGUE_VERSION).
 */
export function effectiveSubpages(user: PermissionSubject): string[] {
  const stored = new Set((Array.isArray(user.subpagePermissions) ? user.subpagePermissions : []).filter(isKnownSubpage));
  const savedAt = typeof user.subpagePermissionsVersion === 'number' ? user.subpagePermissionsVersion : 1;
  const newer = (k: string) => (SUBPAGE_ADDED_IN[k] ?? 1) > savedAt;
  const roleDefault = new Set(defaultSubpagesForRole(user.role));
  const on = new Set(ALL_SUBPAGES.filter((k) => newer(k) && roleDefault.has(k)));
  if (user.subpagePermissionsExplicit === true) {
    for (const k of stored) if (!newer(k)) on.add(k);
  } else {
    for (const keys of Object.values(SUBPAGE_DEFINITIONS)) {
      const known = keys.filter((k) => !newer(k));
      const own = known.filter((k) => stored.has(k));
      for (const k of own.length > 0 ? own : known) on.add(k);
    }
  }
  return ALL_SUBPAGES.filter((k) => on.has(k));
}

/** True if the user may open a module's screen and use its API. */
export function canAccessSubpage(user: PermissionSubject, key: string, ctx: PermissionContext = {}): boolean {
  if (bypassesPermissions(user, ctx)) return true;
  if (!isKnownSubpage(key)) return false;
  if (!effectivePages(user).includes(parentPageOf(key))) return false;
  return effectiveSubpages(user).includes(key);
}

/** An admin-submitted module list: known keys only, de-duplicated, catalogue order. */
export function sanitizeSubpages(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const wanted = new Set(input.filter(isKnownSubpage));
  return ALL_SUBPAGES.filter((k) => wanted.has(k));
}

/** Modules whose effective access changed between two states (ignores admin bypass), for audit details. */
export function moduleAccessChanges(before: PermissionSubject, after: PermissionSubject): { granted: string[]; revoked: string[] } {
  const rbac: PermissionContext = { adminAccessMode: 'rbac', systemMode: 'team' };
  const granted: string[] = [];
  const revoked: string[] = [];
  for (const k of ALL_SUBPAGES) {
    const was = canAccessSubpage(before, k, rbac);
    const now = canAccessSubpage(after, k, rbac);
    if (!was && now) granted.push(k);
    if (was && !now) revoked.push(k);
  }
  return { granted, revoked };
}

// Role matrix (Admin Panel › Roles). A user follows a role's matrix while they have that custom role
// (User.customRole), or have that built-in role and no custom role; an admin's per-user edit
// (User.permissionsOverride) stops role changes from touching that user.

/** Matrix actions. Only 'view' opens screens and APIs; the other actions are stored for the UI. */
export const ROLE_ACTIONS: readonly string[] = ['view', 'create', 'edit', 'delete', 'approve'];

/** Page-level rows of the role matrix and the page each one opens ('projects' opens none). */
export const ROLE_ROW_PAGES: Readonly<Record<string, string | null>> = {
  dashboard: 'dashboard', tickets: 'tickets', projects: null, documents: 'documents', billing: 'billing_view',
  reports: 'reports', devices: 'devices', scada: 'scada', oms: 'oms', users: 'admin', admin: 'admin',
};

/** Module rows of the role matrix. Each sits under its parent row (its page key: scada, reports). */
export const ROLE_MATRIX_SUBPAGES: readonly string[] = [
  'scada.controllers', 'scada.hierarchy', 'scada.provisioning', 'scada.ground_monitoring', 'scada.ground_calibration',
  'reports.controllers', 'reports.ground_monitoring',
];

/** Every row of the role matrix: page rows, then module rows. */
export const ROLE_MATRIX_KEYS: readonly string[] = [...Object.keys(ROLE_ROW_PAGES), ...ROLE_MATRIX_SUBPAGES];

/** Row key -> action -> allowed. */
export type RoleMatrix = Record<string, Record<string, boolean>>;

/** Pages a role matrix decides. Pages without a row (console, super_admin) stay as each user has them. */
const ROLE_CONTROLLED_PAGES: readonly string[] = ALL_PAGES.filter((p) => Object.values(ROLE_ROW_PAGES).includes(p));

/**
 * A role matrix as stored: known rows and actions, boolean values only. A module row with View on
 * also turns its parent row's View on, because a module needs its page.
 */
export function sanitizeRoleMatrix(input: unknown): RoleMatrix {
  const out: RoleMatrix = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const key of ROLE_MATRIX_KEYS) {
    const row = (input as Record<string, unknown>)[key];
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const clean: Record<string, boolean> = {};
    for (const action of ROLE_ACTIONS) {
      const value = (row as Record<string, unknown>)[action];
      if (typeof value === 'boolean') clean[action] = value;
    }
    if (Object.keys(clean).length > 0) out[key] = clean;
  }
  for (const key of ROLE_MATRIX_SUBPAGES) {
    if (out[key]?.view === true) {
      const parent = parentPageOf(key);
      out[parent] = { ...(out[parent] ?? {}), view: true };
    }
  }
  return out;
}

/** Page keys a role matrix opens, in catalogue order. */
export function roleMatrixPages(matrix: RoleMatrix): string[] {
  const open = new Set<string>();
  for (const [row, page] of Object.entries(ROLE_ROW_PAGES)) {
    if (page && matrix[row]?.view === true) open.add(page);
  }
  for (const key of ROLE_MATRIX_SUBPAGES) {
    if (matrix[key]?.view === true) open.add(parentPageOf(key));
  }
  return ALL_PAGES.filter((p) => open.has(p));
}

/**
 * Page and module lists for a user who follows a role:
 * - a page with a matrix row is on exactly when the row (or one of its module rows) has View; a page
 *   without a row (console, super_admin) stays as the user has it;
 * - a module row decides its module. A row the matrix leaves unset counts as off for custom roles
 *   (`unsetModules` 'off') and keeps the user's current access for built-in roles ('keep'), whose
 *   stored matrices predate module rows;
 * - every other module (report tabs, device protocols, admin sections) keeps the user's current
 *   access; a page the role newly opens gets the user's role preset for it;
 * - a page that ends up off has no modules (as in the Admin Panel user grid).
 */
export function applyRoleMatrix(user: PermissionSubject, matrix: RoleMatrix, unsetModules: 'off' | 'keep'): { pages: string[]; subpages: string[] } {
  const pagesBefore = effectivePages(user);
  const subpagesBefore = new Set(effectiveSubpages(user));
  const granted = roleMatrixPages(matrix);
  const pages = ALL_PAGES.filter((p) => (ROLE_CONTROLLED_PAGES.includes(p) ? granted.includes(p) : pagesBefore.includes(p)));
  const preset = defaultSubpagesForRole(user.role);
  const subpages: string[] = [];
  for (const key of ALL_SUBPAGES) {
    const page = parentPageOf(key);
    if (!pages.includes(page)) continue;
    const view = matrix[key]?.view;
    if (ROLE_MATRIX_SUBPAGES.includes(key) && (typeof view === 'boolean' || unsetModules === 'off')) {
      if (view === true) subpages.push(key);
    } else if (pagesBefore.includes(page) ? subpagesBefore.has(key) : preset.includes(key)) {
      subpages.push(key);
    }
  }
  return { pages, subpages };
}

// ─── Backend only ─────────────────────────────────────────────────────────────────────────────

/** Human-readable list of module labels, for 403 messages. */
export const moduleLabels = (keys: readonly string[]): string => keys.map((k) => SUBPAGE_LABELS[k] ?? k).join(', ');

export const isKnownPage = (key: unknown): key is string => typeof key === 'string' && ALL_PAGES.includes(key);

/**
 * True if the user may open a page and use the APIs behind it: the same rule as the frontend's
 * useRole().hasPermission (admin bypass in 'super' access mode, single-user mode opens everything,
 * otherwise the page must be in the user's effective page list).
 */
export function canAccessPage(user: PermissionSubject, page: string, ctx: PermissionContext = {}): boolean {
  if (bypassesPermissions(user, ctx)) return true;
  return isKnownPage(page) && effectivePages(user).includes(page);
}
