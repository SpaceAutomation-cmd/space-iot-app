import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { User, UserRole, PagePermission, ALL_ROLES, ROLE_DEFAULT_PERMISSIONS, ALL_PAGES, ADMIN_EMAIL_CONST } from '../models/User';
import { applyRoleMatrix, defaultSubpagesForRole, moduleAccessChanges, sanitizeSubpages, PermissionSubject, SUBPAGE_CATALOGUE_VERSION } from '../models/modulePermissions';
import { Role, roleMatrixFromStored } from '../models/Role';
import { AdminAccessMode, SystemConfig, SystemMode, invalidateSystemModeCache, DEFAULT_SYSTEM_CONFIG } from '../models/SystemConfig';
import { logActivity } from '../utils/logActivity';
import { auditSnapshot } from '../utils/auditSanitize';
import { containsText, pageParams, queryText } from '../utils/queryParams';
import { removeUserFromGroundSites } from './groundSiteAccessController';
import { buildSuperAdminOverview } from '../services/superAdminOverviewService';
import { disconnectUserSockets } from '../middleware/socketAuth';

// H2: every admin user action is audited with sanitized before/after (never passwords or tokens).
const USER_AUDIT_FIELDS = ['role', 'customRole', 'permissions', 'subpagePermissions', 'subpagePermissionsExplicit', 'subpagePermissionsVersion', 'permissionsOverride', 'isActive', 'name', 'phone', 'department', 'village', 'project'] as const;
const ACCESS_AUDIT_FIELDS = ['role', 'customRole', 'permissions', 'subpagePermissions', 'subpagePermissionsExplicit', 'subpagePermissionsVersion', 'permissionsOverride'] as const;
const auditUser = (req: Request, action: string, target: any, before?: Record<string, unknown>, after?: Record<string, unknown>, details?: Record<string, unknown>) =>
  void logActivity(req.user, action, 'users', target?.email, target?._id ? String(target._id) : undefined, details, { before, after });

/** Plain copy of the fields the module resolver reads (a snapshot taken before a change). */
const accessSubject = (u: any): PermissionSubject => ({
  role: u.role,
  permissions: [...(u.permissions ?? [])],
  subpagePermissions: [...(u.subpagePermissions ?? [])],
  subpagePermissionsExplicit: u.subpagePermissionsExplicit === true,
  subpagePermissionsVersion: typeof u.subpagePermissionsVersion === 'number' ? u.subpagePermissionsVersion : null,
});

/** Audit details: which modules a change opened or closed for the user (effective access, admin bypass ignored). */
const moduleChangeDetails = (before: PermissionSubject, after: any) => {
  const { granted, revoked } = moduleAccessChanges(before, accessSubject(after));
  return { modulesGranted: granted, modulesRevoked: revoked };
};

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));

/**
 * Point a user's pages and modules at their access source: their custom role's matrix when they
 * have one (unset module rows = off), otherwise their built-in role's preset. Clears the per-user
 * override. Returns false if the custom role no longer exists.
 */
async function applyAccessSource(user: any): Promise<boolean> {
  if (user.customRole) {
    const role = await Role.findOne({ slug: user.customRole, isSystem: false });
    if (!role) return false;
    const next = applyRoleMatrix(accessSubject(user), roleMatrixFromStored(role.permissions), 'off');
    user.permissions = next.pages;
    user.subpagePermissions = next.subpages;
  } else {
    user.permissions = [...(ROLE_DEFAULT_PERMISSIONS[user.role as UserRole] || ['dashboard'])];
    user.subpagePermissions = defaultSubpagesForRole(user.role);
  }
  user.subpagePermissionsExplicit = true;
  user.subpagePermissionsVersion = SUBPAGE_CATALOGUE_VERSION;
  user.permissionsOverride = false;
  return true;
}

/** A custom (non-system) role by slug or by _id; null when there is none. */
async function findCustomRole(ref: string) {
  const bySlug = await Role.findOne({ slug: ref, isSystem: false });
  if (bySlug || !mongoose.isValidObjectId(ref)) return bySlug;
  return Role.findOne({ _id: ref, isSystem: false });
}

/** The pages and modules a new user of `role` starts with: the role's preset. */
const presetAccess = (role: string) => ({
  pages: [...(ROLE_DEFAULT_PERMISSIONS[role as UserRole] || ['dashboard'])] as string[],
  subpages: defaultSubpagesForRole(role),
});


/**
 * GET /api/admin/users
 */
export const getUsers = async (req: Request, res: Response) => {
  try {
    const { role, status } = req.query;
    const search = queryText(req.query.search);
    const { page, limit, skip } = pageParams(req.query, 100);

    const filter: any = {};

    // Regular admins cannot see super_admin or other admin accounts
    if (req.user.role !== 'super_admin') {
      filter.role = { $nin: ['super_admin', 'admin'] };
    }

    if (typeof role === 'string' && ALL_ROLES.includes(role as UserRole)) {
      // Only apply role filter if it doesn't conflict with visibility rule above
      if (req.user.role === 'super_admin') {
        filter.role = role;
      } else if (!['super_admin', 'admin'].includes(role as string)) {
        filter.role = role;
      }
    }
    if (status === 'active') filter.isActive = true;
    if (status === 'inactive') filter.isActive = false;
    if (search) {
      // Escaped: the text matches literally ("Crew (" is not an invalid pattern).
      const text = containsText(search);
      filter.$or = [{ name: text }, { email: text }, { department: text }, { phone: text }];
    }

    const [users, total] = await Promise.all([
      User.find(filter)
        .select('-password')
        .populate('roleAssignedBy', 'name email')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      User.countDocuments(filter)
    ]);

    res.json({
      success: true,
      users,
      pagination: { total, page, limit, pages: Math.ceil(total / limit) }
    });
  } catch (error) {
    console.error('Admin getUsers error:', error);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
};

/**
 * POST /api/admin/users
 * Create a new user (admin only).
 *
 * Optional `customRoleId` (a custom role's _id or slug; `customRole` is accepted too): the user is
 * created following that role, exactly as Edit User assigns one. Their pages and modules are the
 * role's matrix applied to the base role's preset (applyRoleMatrix, unset module rows off). Lists the
 * client sends that differ from that were edited by hand, so the user is marked permissionsOverride
 * and later role matrix changes leave them alone.
 */
export const createUser = async (req: Request, res: Response) => {
  try {
    const { name, email, password, role, permissions, subpagePermissions, phone, department, village, project, userType, purposeType } = req.body;
    const customRoleRef: unknown = req.body?.customRoleId ?? req.body?.customRole;

    if (!name || !email || !password || !role) {
      return res.status(400).json({
        error: 'Missing required fields',
        message: 'name, email, password, and role are required'
      });
    }

    // Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(String(email).trim())) {
      return res.status(400).json({ error: 'Invalid email format' });
    }

    if (!ALL_ROLES.includes(role as UserRole)) {
      return res.status(400).json({
        error: 'Invalid role',
        message: `Role must be one of: ${ALL_ROLES.join(', ')}`
      });
    }

    // super_admin role cannot be assigned by anyone — it is reserved for the designated email
    if (role === 'super_admin') {
      return res.status(403).json({
        error: 'Cannot assign super_admin role',
        message: 'The super_admin role is reserved and cannot be assigned manually'
      });
    }

    if (customRoleRef !== undefined && customRoleRef !== null && typeof customRoleRef !== 'string') {
      return res.status(400).json({ error: 'Invalid customRoleId', message: 'customRoleId must be a custom role id or slug' });
    }
    const customRoleDoc = typeof customRoleRef === 'string' && customRoleRef.trim()
      ? await findCustomRole(customRoleRef.trim())
      : null;
    if (typeof customRoleRef === 'string' && customRoleRef.trim() && !customRoleDoc) {
      return res.status(400).json({
        error: 'Custom role not found',
        code: 'CUSTOM_ROLE_NOT_FOUND',
        message: `No custom role "${customRoleRef.trim()}". Pick one from Admin Panel › Roles.`,
      });
    }

    const existing = await User.findOne({ email: email.toLowerCase().trim() });
    if (existing) {
      return res.status(409).json({
        error: 'Email already exists',
        message: 'A user with this email already exists'
      });
    }

    // The access source: the custom role's matrix over the base role's preset (the same
    // applyRoleMatrix path as Edit User), or the preset itself.
    const preset = presetAccess(role);
    const source = customRoleDoc
      ? applyRoleMatrix(
          { role, permissions: preset.pages, subpagePermissions: preset.subpages, subpagePermissionsExplicit: true, subpagePermissionsVersion: SUBPAGE_CATALOGUE_VERSION },
          roleMatrixFromStored(customRoleDoc.permissions),
          'off',
        )
      : preset;

    // Use provided permissions or the access source's pages
    const userPermissions: PagePermission[] =
      Array.isArray(permissions) && permissions.length > 0
        ? permissions.filter((p: string) => ALL_PAGES.includes(p as PagePermission))
        : (source.pages as PagePermission[]);

    // Module permissions: the submitted list (known keys only), or the access source's when the
    // client sends none. Either way the list is explicit: unlisted modules are off.
    if (subpagePermissions !== undefined && !Array.isArray(subpagePermissions)) {
      return res.status(400).json({ error: 'Invalid subpagePermissions', message: 'subpagePermissions must be an array of module keys' });
    }
    const validSubpagePerms: string[] = Array.isArray(subpagePermissions)
      ? sanitizeSubpages(subpagePermissions)
      : source.subpages;

    // Lists that differ from the access source were customised in the Admin Panel: role matrix
    // changes must not overwrite them.
    const permissionsOverride = !sameSet(userPermissions, source.pages) || !sameSet(validSubpagePerms, source.subpages);

    const newUser = new User({
      name: name.trim(),
      email: email.toLowerCase().trim(),
      password,
      role,
      customRole: customRoleDoc?.slug ?? null,
      permissions: userPermissions,
      subpagePermissions: validSubpagePerms,
      subpagePermissionsExplicit: true,
      subpagePermissionsVersion: SUBPAGE_CATALOGUE_VERSION,
      permissionsOverride,
      authProvider: 'local',
      isActive: true,
      // Admin-provisioned accounts are vouched for by the admin and skip self-verification.
      isEmailVerified: true,
      phone: phone?.trim() || undefined,
      department: department?.trim() || undefined,
      village: village?.trim() || undefined,
      project: project?.trim() || undefined,
      userType: userType || 'team',
      purposeType: purposeType || undefined,
      roleAssignedBy: req.user._id,
      roleAssignedAt: new Date()
    });

    await newUser.save();
    console.log(`Admin ${req.user.email} created user ${newUser.email} with role ${role}${customRoleDoc ? ` and custom role ${customRoleDoc.slug}` : ''}`);
    auditUser(req, 'CREATE_USER', newUser, undefined, auditSnapshot(newUser, [...USER_AUDIT_FIELDS, 'email']),
      customRoleDoc
        ? { customRole: customRoleDoc.slug, customRoleName: customRoleDoc.name, followsCustomRole: !permissionsOverride }
        : undefined);

    res.status(201).json({
      success: true,
      message: `User ${newUser.name} created successfully`,
      user: newUser.toJSON()
    });
  } catch (error: any) {
    console.error('Admin createUser error:', error);
    if (error.code === 11000) {
      return res.status(409).json({ error: 'Email already exists' });
    }
    res.status(500).json({ error: 'Failed to create user' });
  }
};

/**
 * PATCH /api/admin/users/:id/role
 */
export const updateUserRole = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { role, resetPermissions = true } = req.body;

    if (!role || !ALL_ROLES.includes(role as UserRole)) {
      return res.status(400).json({
        error: 'Invalid role',
        message: `Role must be one of: ${ALL_ROLES.join(', ')}`
      });
    }

    const targetUser = await User.findById(id);
    if (!targetUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    // super_admin role cannot be assigned to anyone
    if (role === 'super_admin') {
      return res.status(403).json({
        error: 'Cannot assign super_admin role',
        message: 'The super_admin role is reserved and cannot be assigned manually'
      });
    }

    // Protect the designated super admin email — its role cannot be changed
    if (targetUser.email === ADMIN_EMAIL_CONST) {
      return res.status(403).json({
        error: 'Cannot change super admin role',
        message: 'The super admin account role cannot be changed'
      });
    }

    // Regular admins cannot modify other admin or super_admin accounts
    if (req.user.role !== 'super_admin' && ['admin', 'super_admin'].includes(targetUser.role)) {
      return res.status(403).json({
        error: 'Insufficient permissions',
        message: 'Only the super admin can modify admin accounts'
      });
    }

    const roleBefore = auditSnapshot(targetUser, ACCESS_AUDIT_FIELDS);
    const accessBefore = accessSubject(targetUser);
    targetUser.role = role as UserRole;
    if (resetPermissions) {
      // Pages AND modules go back to the access source (explicit from now on): the custom role's
      // matrix if the user has one, otherwise the new role's preset. A custom role that no longer
      // exists is dropped.
      if (!(await applyAccessSource(targetUser))) {
        targetUser.customRole = null;
        await applyAccessSource(targetUser);
      }
    }
    targetUser.roleAssignedBy = req.user._id;
    targetUser.roleAssignedAt = new Date();
    await targetUser.save();

    console.log(`Admin ${req.user.email} changed role of ${targetUser.email} to ${role}`);
    auditUser(req, 'UPDATE_USER_ROLE', targetUser, roleBefore, auditSnapshot(targetUser, ACCESS_AUDIT_FIELDS),
      moduleChangeDetails(accessBefore, targetUser));

    res.json({
      success: true,
      message: `User role updated to ${role}`,
      user: targetUser.toJSON()
    });
  } catch (error) {
    console.error('Admin updateUserRole error:', error);
    res.status(500).json({ error: 'Failed to update role' });
  }
};

/**
 * PATCH /api/admin/users/:id/permissions
 */
export const updateUserPermissions = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { permissions, subpagePermissions } = req.body;

    if (!Array.isArray(permissions)) {
      return res.status(400).json({
        error: 'Invalid permissions',
        message: 'permissions must be an array of page names'
      });
    }

    const validPermissions = permissions.filter((p: string) =>
      ALL_PAGES.includes(p as PagePermission)
    ) as PagePermission[];

    // Module permissions: when sent, the list becomes the user's complete, explicit module grant
    // list (unknown keys dropped). When omitted, the stored module permissions are left unchanged.
    if (subpagePermissions !== undefined && !Array.isArray(subpagePermissions)) {
      return res.status(400).json({ error: 'Invalid subpagePermissions', message: 'subpagePermissions must be an array of module keys' });
    }
    const validSubpagePerms: string[] | null = Array.isArray(subpagePermissions) ? sanitizeSubpages(subpagePermissions) : null;

    const targetUser = await User.findById(id);
    if (!targetUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Protect admin/super_admin accounts from being modified by regular admins
    if (req.user.role !== 'super_admin' && ['admin', 'super_admin'].includes(targetUser.role)) {
      return res.status(403).json({
        error: 'Insufficient permissions',
        message: 'Only the super admin can modify admin account permissions'
      });
    }

    // Super admin always retains super_admin permission (cannot be stripped)
    if (targetUser.email === ADMIN_EMAIL_CONST) {
      if (!validPermissions.includes('super_admin')) validPermissions.push('super_admin');
      if (!validPermissions.includes('admin')) validPermissions.push('admin');
    }

    const permsBefore = auditSnapshot(targetUser, ACCESS_AUDIT_FIELDS);
    const accessBefore = accessSubject(targetUser);
    targetUser.permissions = validPermissions;
    if (validSubpagePerms) {
      targetUser.subpagePermissions = validSubpagePerms;
      targetUser.subpagePermissionsExplicit = true;
      // The admin saw and saved every module of today's catalogue: newer-module defaults no longer apply.
      targetUser.subpagePermissionsVersion = SUBPAGE_CATALOGUE_VERSION;
    }
    // Set by hand: role matrix changes (custom or built-in role) leave this user alone from now on.
    targetUser.permissionsOverride = true;
    await targetUser.save();

    console.log(`Admin ${req.user.email} updated permissions of ${targetUser.email}`);
    auditUser(req, 'UPDATE_USER_PERMISSIONS', targetUser, permsBefore, auditSnapshot(targetUser, ACCESS_AUDIT_FIELDS),
      moduleChangeDetails(accessBefore, targetUser));

    res.json({
      success: true,
      message: 'Permissions updated successfully',
      user: targetUser.toJSON()
    });
  } catch (error) {
    console.error('Admin updateUserPermissions error:', error);
    res.status(500).json({ error: 'Failed to update permissions' });
  }
};

/**
 * PATCH /api/admin/users/:id/custom-role   { customRole: '<slug>' | null }
 * Assign a custom role (its matrix sets the user's pages and modules; the base role still decides
 * what the user may do), re-apply the same role (drops a per-user override), or remove it (back to
 * the base role's preset). Audited with before / after and the modules granted / revoked.
 */
export const updateUserCustomRole = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { customRole } = req.body ?? {};
    if (customRole !== null && customRole !== '' && typeof customRole !== 'string') {
      return res.status(400).json({ error: 'Invalid customRole', message: 'customRole must be a custom role slug or null' });
    }
    const slug = typeof customRole === 'string' && customRole.trim() ? customRole.trim() : null;

    const targetUser = await User.findById(id);
    if (!targetUser) return res.status(404).json({ error: 'User not found' });

    if (targetUser.email === ADMIN_EMAIL_CONST) {
      return res.status(403).json({ error: 'Cannot change super admin access', message: 'The super admin account cannot have a custom role' });
    }
    if (req.user.role !== 'super_admin' && ['admin', 'super_admin'].includes(targetUser.role)) {
      return res.status(403).json({ error: 'Insufficient permissions', message: 'Only the super admin can modify admin accounts' });
    }

    if (slug) {
      const role = await Role.findOne({ slug, isSystem: false });
      if (!role) return res.status(404).json({ error: 'Custom role not found', message: `No custom role "${slug}"` });
    }

    const before = auditSnapshot(targetUser, ACCESS_AUDIT_FIELDS);
    const accessBefore = accessSubject(targetUser);
    const customRoleBefore = targetUser.customRole ?? null;
    targetUser.customRole = slug;
    await applyAccessSource(targetUser);
    targetUser.roleAssignedBy = req.user._id;
    targetUser.roleAssignedAt = new Date();
    await targetUser.save();

    console.log(`Admin ${req.user.email} set custom role of ${targetUser.email} to ${slug ?? 'none'}`);
    auditUser(req, 'UPDATE_USER_CUSTOM_ROLE', targetUser, before, auditSnapshot(targetUser, ACCESS_AUDIT_FIELDS),
      { customRoleBefore, customRoleAfter: slug, ...moduleChangeDetails(accessBefore, targetUser) });

    res.json({
      success: true,
      message: slug ? `Custom role set to ${slug}` : 'Custom role removed',
      user: targetUser.toJSON(),
    });
  } catch (error) {
    console.error('Admin updateUserCustomRole error:', error);
    res.status(500).json({ error: 'Failed to update custom role' });
  }
};

/**
 * PATCH /api/admin/users/:id/profile
 * Update user profile fields (name, phone, department, village, project)
 */
export const updateUserProfile = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { name, phone, department, village, project } = req.body;

    const targetUser = await User.findById(id);
    if (!targetUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Regular admins cannot modify admin or super_admin accounts
    if (req.user.role !== 'super_admin' && ['admin', 'super_admin'].includes(targetUser.role)) {
      return res.status(403).json({
        error: 'Insufficient permissions',
        message: 'Only the super admin can modify admin account profiles'
      });
    }

    const PROFILE_FIELDS = ['name', 'phone', 'department', 'village', 'project'];
    const profileBefore = auditSnapshot(targetUser, PROFILE_FIELDS);
    if (name) targetUser.name = name.trim();
    if (phone !== undefined) targetUser.phone = phone?.trim() || undefined;
    if (department !== undefined) targetUser.department = department?.trim() || undefined;
    if (village !== undefined) targetUser.village = village?.trim() || undefined;
    if (project !== undefined) targetUser.project = project?.trim() || undefined;

    await targetUser.save();
    auditUser(req, 'UPDATE_USER_PROFILE', targetUser, profileBefore, auditSnapshot(targetUser, PROFILE_FIELDS));

    res.json({
      success: true,
      message: 'Profile updated successfully',
      user: targetUser.toJSON()
    });
  } catch (error) {
    console.error('Admin updateUserProfile error:', error);
    res.status(500).json({ error: 'Failed to update profile' });
  }
};

/**
 * PATCH /api/admin/users/:id/active
 */
export const toggleUserActive = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { isActive } = req.body;

    if (typeof isActive !== 'boolean') {
      return res.status(400).json({ error: 'isActive must be a boolean' });
    }

    const targetUser = await User.findById(id);
    if (!targetUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Protect the designated super admin from being disabled
    if (targetUser.email === ADMIN_EMAIL_CONST) {
      return res.status(403).json({
        error: 'Cannot disable super admin',
        message: 'The super admin account cannot be disabled'
      });
    }

    // Regular admins cannot toggle active status on admin/super_admin accounts
    if (req.user.role !== 'super_admin' && ['admin', 'super_admin'].includes(targetUser.role)) {
      return res.status(403).json({
        error: 'Insufficient permissions',
        message: 'Only the super admin can enable/disable admin accounts'
      });
    }

    if (targetUser._id.toString() === req.user._id.toString()) {
      return res.status(403).json({
        error: 'Cannot disable yourself',
        message: 'You cannot disable your own account'
      });
    }

    const activeBefore = auditSnapshot(targetUser, ['isActive']);
    targetUser.isActive = isActive;
    await targetUser.save();

    console.log(`Admin ${req.user.email} ${isActive ? 'enabled' : 'disabled'} user ${targetUser.email}`);
    // L-02: a disabled user's live sockets close now (new ones are refused by socketAuth).
    if (!isActive) disconnectUserSockets(req.app?.get?.('io'), String(targetUser._id));
    auditUser(req, isActive ? 'ENABLE_USER' : 'DISABLE_USER', targetUser, activeBefore, auditSnapshot(targetUser, ['isActive']));

    res.json({
      success: true,
      message: `User account ${isActive ? 'enabled' : 'disabled'} successfully`,
      user: targetUser.toJSON()
    });
  } catch (error) {
    console.error('Admin toggleUserActive error:', error);
    res.status(500).json({ error: 'Failed to update user status' });
  }
};

/**
 * DELETE /api/admin/users/:id
 */
export const deleteUser = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const targetUser = await User.findById(id);
    if (!targetUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    // The super admin account can never be deleted
    if (targetUser.email === ADMIN_EMAIL_CONST) {
      return res.status(403).json({
        error: 'Cannot delete super admin',
        message: 'The super admin account cannot be deleted'
      });
    }

    // Regular admins cannot delete other admin/super_admin accounts
    if (req.user.role !== 'super_admin' && ['admin', 'super_admin'].includes(targetUser.role)) {
      return res.status(403).json({
        error: 'Insufficient permissions',
        message: 'Only the super admin can delete admin accounts'
      });
    }

    if (targetUser._id.toString() === req.user._id.toString()) {
      return res.status(403).json({
        error: 'Cannot delete yourself',
        message: 'You cannot delete your own account'
      });
    }

    const deletedSnapshot = auditSnapshot(targetUser, [...USER_AUDIT_FIELDS, 'email']);
    await User.deleteOne({ _id: id });
    await removeUserFromGroundSites(String(targetUser._id));
    disconnectUserSockets(req.app?.get?.('io'), String(targetUser._id));   // L-02
    console.log(`Admin ${req.user.email} deleted user ${targetUser.email}`);
    auditUser(req, 'DELETE_USER', targetUser, deletedSnapshot, undefined);

    res.json({
      success: true,
      message: `User ${targetUser.name} deleted successfully`
    });
  } catch (error) {
    console.error('Admin deleteUser error:', error);
    res.status(500).json({ error: 'Failed to delete user' });
  }
};

/**
 * GET /api/admin/stats
 */
export const getStats = async (req: Request, res: Response) => {
  try {
    // Regular admins only see stats for non-admin/non-super_admin users
    const hiddenRoles: UserRole[] = ['super_admin', 'admin'];
    const statsFilter = req.user.role !== 'super_admin' ? { role: { $nin: hiddenRoles } } : {};
    const statsFilterActive = req.user.role !== 'super_admin' ? { role: { $nin: hiddenRoles }, isActive: true } : { isActive: true };

    const [total, active, byRole] = await Promise.all([
      User.countDocuments(statsFilter),
      User.countDocuments(statsFilterActive),
      User.aggregate([
        ...(req.user.role !== 'super_admin' ? [{ $match: { role: { $nin: ['super_admin', 'admin'] } } }] : []),
        { $group: { _id: '$role', count: { $sum: 1 }, active: { $sum: { $cond: ['$isActive', 1, 0] } } } }
      ])
    ]);

    const roleBreakdown: Record<string, { total: number; active: number }> = {};
    for (const r of byRole) {
      roleBreakdown[r._id] = { total: r.count, active: r.active };
    }

    // Ensure all roles are present
    const roles: Record<string, { total: number; active: number }> = {};
    for (const role of ALL_ROLES) {
      roles[role] = roleBreakdown[role] || { total: 0, active: 0 };
    }

    res.json({
      success: true,
      stats: { totalUsers: total, activeUsers: active, roles }
    });
  } catch (error) {
    console.error('Admin getStats error:', error);
    res.status(500).json({ error: 'Failed to fetch stats' });
  }
};

/**
 * GET /api/admin/config  — public (no auth required for reading mode)
 */
export const getSystemConfig = async (req: Request, res: Response) => {
  try {
    // Read-only (SEC-14): the document is seeded at startup (ensureSystemConfig); until then the
    // schema defaults are reported. An anonymous GET never writes.
    const cfg = await SystemConfig.findOne().lean();
    res.json({
      success: true,
      config: {
        mode: cfg?.mode ?? DEFAULT_SYSTEM_CONFIG.mode,
        adminAccessMode: cfg?.adminAccessMode ?? DEFAULT_SYSTEM_CONFIG.adminAccessMode,
        companyName: cfg?.companyName
      }
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch system config' });
  }
};

/**
 * PATCH /api/admin/config  — admin only
 */
export const updateSystemConfig = async (req: Request, res: Response) => {
  try {
    const { mode, adminAccessMode, companyName } = req.body;

    if (mode && !['single', 'team'].includes(mode)) {
      return res.status(400).json({ error: 'mode must be "single" or "team"' });
    }
    if (adminAccessMode && !['super', 'rbac'].includes(adminAccessMode)) {
      return res.status(400).json({ error: 'adminAccessMode must be "super" or "rbac"' });
    }

    let cfg = await SystemConfig.findOne();
    if (!cfg) cfg = new SystemConfig({ mode: 'team' });
    const CONFIG_FIELDS = ['mode', 'adminAccessMode', 'companyName'];
    const configBefore = auditSnapshot(cfg, CONFIG_FIELDS);

    if (mode) cfg.mode = mode as SystemMode;
    if (adminAccessMode) cfg.adminAccessMode = adminAccessMode as AdminAccessMode;
    if (companyName !== undefined) cfg.companyName = companyName?.trim() || undefined;
    cfg.updatedBy = req.user._id;
    await cfg.save();

    invalidateSystemModeCache();
    void logActivity(req.user, 'UPDATE_SYSTEM_CONFIG', 'system', 'System configuration', String(cfg._id), undefined,
      { before: configBefore, after: auditSnapshot(cfg, CONFIG_FIELDS) });

    console.log(
      `Admin ${req.user.email} changed system config: mode=${cfg.mode}, adminAccessMode=${cfg.adminAccessMode ?? 'super'}`
    );
    res.json({
      success: true,
      config: {
        mode: cfg.mode,
        adminAccessMode: cfg.adminAccessMode ?? 'super',
        companyName: cfg.companyName
      }
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update system config' });
  }
};

/**
 * GET /api/admin/super-overview — super_admin only (route: authorize('super_admin'); plain admin → 403).
 * Accounts, recent sign-ins, MongoDB storage, connectivity and active alarms (services/superAdminOverviewService.ts).
 */
export const getSuperAdminOverview = async (req: Request, res: Response) => {
  if (req.user?.role !== 'super_admin') {
    // Defence in depth: the route already refuses every other role.
    return res.status(403).json({ error: 'Insufficient permissions', code: 'FORBIDDEN' });
  }
  try {
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, ...(await buildSuperAdminOverview()) });
  } catch (error) {
    console.error('Admin getSuperAdminOverview error:', error);
    res.status(500).json({ error: 'Failed to build the overview' });
  }
};
