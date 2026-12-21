import { Request, Response } from 'express';
import { Role, DEFAULT_ROLES, roleMatrixFromStored as fromStored, roleMatrixToStored as toStored } from '../models/Role';
import { User, SCHEMA_ROLES, UserRole } from '../models/User';
import { logActivity } from '../utils/logActivity';
import {
  ROLE_ACTIONS, ROLE_MATRIX_KEYS, RoleMatrix, applyRoleMatrix, sanitizeRoleMatrix, SUBPAGE_CATALOGUE_VERSION, type PermissionSubject,
} from '../models/modulePermissions';

/**
 * /api/roles: built-in (isSystem) and custom roles with a permission matrix (rows x view / create /
 * edit / delete / approve; module rows such as scada.controllers sit under their page row).
 *
 * Who follows a role's matrix (their pages and modules are rewritten when the role changes):
 *   - custom role: users whose User.customRole is the role's slug;
 *   - built-in role: users whose User.role is the slug and who have no custom role.
 * Users an admin edited by hand (User.permissionsOverride) are left alone. Only `view` opens screens
 * and APIs (applyRoleMatrix in models/modulePermissions.ts); the other actions are stored for the UI.
 * Storage: module rows are stored as 'scada:controllers' (models/Role.ts, MongoDB < 5.0); the API
 * speaks 'scada.controllers'.
 */

const slugFor = (name: string) => name.trim().toLowerCase().replace(/\s+/g, '_');

/** Audit form of a matrix: one readable string per row ("scada.controllers: view"). No dotted keys. */
const matrixGrants = (matrix: RoleMatrix): string[] => ROLE_MATRIX_KEYS
  .map((key) => [key, ROLE_ACTIONS.filter((a) => matrix[key]?.[a] === true)] as const)
  .filter(([, actions]) => actions.length > 0)
  .map(([key, actions]) => `${key}: ${actions.join(', ')}`);

const roleSnapshot = (role: any) => ({
  name: role.name, slug: role.slug, description: role.description, color: role.color, isSystem: role.isSystem === true,
  grants: matrixGrants(fromStored(role.permissions)),
});

/** Rows whose View a change switched on / off. */
const viewChanges = (before: RoleMatrix, after: RoleMatrix) => ({
  viewGranted: ROLE_MATRIX_KEYS.filter((k) => before[k]?.view !== true && after[k]?.view === true),
  viewRevoked: ROLE_MATRIX_KEYS.filter((k) => before[k]?.view === true && after[k]?.view !== true),
});

/** API form of a role document. */
const present = (role: any, extra: Record<string, unknown> = {}) => {
  const plain = typeof role.toObject === 'function' ? role.toObject() : { ...role };
  return { ...plain, permissions: fromStored(plain.permissions), ...extra };
};

const sameList = (a: unknown, b: readonly string[]) =>
  Array.isArray(a) && a.length === b.length && a.every((v, i) => v === b[i]);

/** Users who follow a role (see the header), without a per-user override. */
async function roleFollowers(role: { slug: string; isSystem?: boolean }) {
  // Only built-in roles are stored in User.role, so a system role's slug is a UserRole.
  const filter = role.isSystem ? { role: role.slug as UserRole, customRole: null } : { customRole: role.slug };
  return User.find({ ...filter, permissionsOverride: { $ne: true } });
}

/**
 * Re-apply a role's matrix to its followers. Custom roles decide every module row (unset = off);
 * built-in roles only the module rows they set (their stored matrices predate module rows).
 * Returns the ids of users whose lists changed.
 */
export async function syncRoleFollowers(role: { slug: string; isSystem?: boolean; permissions?: unknown }): Promise<string[]> {
  const matrix = fromStored(role.permissions);
  const changed: string[] = [];
  for (const u of await roleFollowers(role)) {
    const subject: PermissionSubject = {
      role: u.role, permissions: u.permissions, subpagePermissions: u.subpagePermissions, subpagePermissionsExplicit: u.subpagePermissionsExplicit,
      subpagePermissionsVersion: u.subpagePermissionsVersion,
    };
    const next = applyRoleMatrix(subject, matrix, role.isSystem ? 'keep' : 'off');
    if (u.subpagePermissionsExplicit === true && u.subpagePermissionsVersion === SUBPAGE_CATALOGUE_VERSION
      && sameList(u.permissions, next.pages) && sameList(u.subpagePermissions, next.subpages)) continue;
    await User.updateOne({ _id: u._id }, { $set: {
      permissions: next.pages, subpagePermissions: next.subpages, subpagePermissionsExplicit: true, subpagePermissionsVersion: SUBPAGE_CATALOGUE_VERSION,
    } });
    changed.push(String(u._id));
  }
  return changed;
}

interface SyncReport { usersSynced: number; syncedUserIds: string[]; syncFailed?: true }

/** Re-apply a role and say what happened, without failing the request that changed the role. */
async function syncAndReport(role: any): Promise<SyncReport> {
  try {
    const ids = await syncRoleFollowers(role);
    return { usersSynced: ids.length, syncedUserIds: ids };
  } catch (err) {
    console.error('[Roles] Failed to apply role to its users:', err);
    return { usersSynced: 0, syncedUserIds: [], syncFailed: true };
  }
}

// ── Seed default roles once ─────────────────────────────────────────────────

export const seedDefaultRoles = async () => {
  for (const def of DEFAULT_ROLES) {
    const exists = await Role.findOne({ slug: def.slug });
    if (!exists) {
      await Role.create({ ...def });
      console.log(`[Roles] Seeded role: ${def.name}`);
    }
  }
};

// ── GET /api/roles ──────────────────────────────────────────────────────────

export const getRoles = async (req: Request, res: Response) => {
  try {
    const roles = await Role.find().sort({ isSystem: -1, name: 1 });
    // Members: built-in role = users with that role; custom role = users with that custom role.
    const result = await Promise.all(roles.map(async (r) => present(r, {
      memberCount: await User.countDocuments(r.isSystem ? { role: r.slug as UserRole } : { customRole: r.slug }),
    })));
    res.json({ success: true, roles: result });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch roles' });
  }
};

// ── GET /api/roles/:slug ────────────────────────────────────────────────────

export const getRole = async (req: Request, res: Response) => {
  try {
    const role = await Role.findOne({ slug: req.params.slug });
    if (!role) return res.status(404).json({ error: 'Role not found' });
    res.json({ success: true, role: present(role) });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch role' });
  }
};

// ── POST /api/roles ─────────────────────────────────────────────────────────

export const createRole = async (req: Request, res: Response) => {
  try {
    const { name, description, color, permissions } = req.body;

    if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ error: 'Role name is required' });

    const slug = slugFor(name);
    if (SCHEMA_ROLES.includes(slug)) {
      return res.status(409).json({ error: 'This name is reserved for a built-in role', message: `Choose another name than "${name.trim()}"` });
    }
    const exists = await Role.findOne({ slug });
    if (exists) return res.status(409).json({ error: 'A role with this name already exists' });

    const matrix = sanitizeRoleMatrix(permissions);
    const role = await Role.create({
      name: name.trim(),
      slug,
      description: typeof description === 'string' ? description.trim() : undefined,
      color: typeof color === 'string' && color ? color : '#6366f1',
      isSystem: false,
      permissions: toStored(matrix),
      createdBy: req.user._id,
    });

    await logActivity(req.user, 'CREATE_ROLE', 'roles', role.name, role._id.toString(),
      viewChanges({}, matrix), { after: roleSnapshot(role) });
    res.status(201).json({ success: true, role: present(role, { memberCount: 0 }) });
  } catch (error: any) {
    if (error.code === 11000) return res.status(409).json({ error: 'Role already exists' });
    res.status(500).json({ error: 'Failed to create role' });
  }
};

// ── PATCH /api/roles/:slug ──────────────────────────────────────────────────

export const updateRole = async (req: Request, res: Response) => {
  try {
    const role = await Role.findOne({ slug: req.params.slug });
    if (!role) return res.status(404).json({ error: 'Role not found' });

    const { name, description, color, permissions } = req.body;
    const before = roleSnapshot(role);
    const matrixBefore = fromStored(role.permissions);
    const oldSlug = role.slug;

    // Custom roles can be renamed; the slug follows the name and members move with it.
    if (typeof name === 'string' && name.trim() && !role.isSystem) {
      const slug = slugFor(name);
      if (slug !== oldSlug) {
        if (SCHEMA_ROLES.includes(slug)) return res.status(409).json({ error: 'This name is reserved for a built-in role' });
        if (await Role.findOne({ slug })) return res.status(409).json({ error: 'A role with this name already exists' });
      }
      role.name = name.trim();
      role.slug = slug;
    }
    if (description !== undefined) role.description = typeof description === 'string' ? description.trim() : undefined;
    if (typeof color === 'string' && color) role.color = color;
    // A matrix in the request replaces the stored one and is applied to the members; a request
    // without one (name / description / colour only) leaves the members alone.
    const hasMatrix = !!permissions && typeof permissions === 'object' && !Array.isArray(permissions);
    const matrix = hasMatrix ? sanitizeRoleMatrix(permissions) : matrixBefore;
    if (hasMatrix) {
      role.permissions = toStored(matrix);
      role.markModified('permissions');
    }

    await role.save();
    if (role.slug !== oldSlug) await User.updateMany({ customRole: oldSlug }, { $set: { customRole: role.slug } });

    // Members follow the new matrix (unless an admin overrode a member's permissions by hand).
    const sync: SyncReport = hasMatrix ? await syncAndReport(role) : { usersSynced: 0, syncedUserIds: [] };

    await logActivity(req.user, 'UPDATE_ROLE', 'roles', role.name, role._id.toString(),
      { ...viewChanges(matrixBefore, matrix), ...sync, ...(role.slug !== oldSlug ? { renamedFrom: oldSlug } : {}) },
      { before, after: roleSnapshot(role) });

    res.json({
      success: true,
      role: present(role),
      usersSynced: sync.usersSynced,
      ...(sync.syncFailed ? { warning: 'Role saved, but its members could not all be updated. Save it again to retry.' } : {}),
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update role' });
  }
};

// ── DELETE /api/roles/:slug ─────────────────────────────────────────────────

export const deleteRole = async (req: Request, res: Response) => {
  try {
    const role = await Role.findOne({ slug: req.params.slug });
    if (!role) return res.status(404).json({ error: 'Role not found' });
    if (role.isSystem) return res.status(403).json({ error: 'System roles cannot be deleted' });

    const memberCount = await User.countDocuments({ customRole: role.slug }) + await User.countDocuments({ role: role.slug as UserRole });
    if (memberCount > 0) {
      return res.status(409).json({
        error: `Cannot delete: ${memberCount} user(s) have this role. Reassign them first.`,
      });
    }

    await Role.deleteOne({ slug: role.slug });
    await logActivity(req.user, 'DELETE_ROLE', 'roles', role.name, role._id.toString(), undefined, { before: roleSnapshot(role) });

    res.json({ success: true, message: `Role "${role.name}" deleted` });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete role' });
  }
};
