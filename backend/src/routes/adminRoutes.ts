import { Router } from 'express';
import { auth } from '../middleware/auth';
import { authorize } from '../middleware/authorize';
import {
  getUsers,
  createUser,
  updateUserRole,
  updateUserPermissions,
  updateUserCustomRole,
  updateUserProfile,
  toggleUserActive,
  deleteUser,
  getStats,
  getSystemConfig,
  updateSystemConfig,
  getSuperAdminOverview,
} from '../controllers/adminController';
import {
  listGroundSiteAccess,
  setGroundSiteAllowedUsers,
  getUserGroundSites,
  setUserGroundSites,
} from '../controllers/groundSiteAccessController';
import { createGroundSite } from '../controllers/groundSiteController';

const router = Router();

// Public config endpoint (mode check for frontend)
router.get('/config', getSystemConfig);

// All admin routes require authentication + admin or super_admin role
router.use(auth, authorize('admin', 'super_admin'));

// System config changes are super_admin only
router.patch('/config',                    authorize('super_admin'), updateSystemConfig);
router.get('/users',                       getUsers);
router.post('/users',                      createUser);
router.patch('/users/:id/role',            updateUserRole);
router.patch('/users/:id/permissions',     updateUserPermissions);
router.patch('/users/:id/custom-role',     updateUserCustomRole);
router.patch('/users/:id/profile',         updateUserProfile);
router.patch('/users/:id/active',          toggleUserActive);
router.delete('/users/:id',               deleteUser);
router.get('/stats',                       getStats);
// Platform-wide overview (accounts, sign-ins, storage, connectivity, alarms): super_admin ONLY.
// authorize('super_admin') does not admit plain admin (withSuperAdmin only widens lists naming 'admin').
router.get('/super-overview',              authorize('super_admin'), getSuperAdminOverview);

// Ground Monitoring site visibility (Admin Panel only): per site and per user.
router.get('/ground-sites',                listGroundSiteAccess);
router.post('/ground-sites',               createGroundSite);   // register a live unregistered site
router.put('/ground-sites/:id/access',     setGroundSiteAllowedUsers);
router.get('/users/:id/ground-sites',      getUserGroundSites);
router.put('/users/:id/ground-sites',      setUserGroundSites);

export default router;
