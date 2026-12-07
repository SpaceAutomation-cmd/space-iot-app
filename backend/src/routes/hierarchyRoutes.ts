import { Request, Response, NextFunction, Router } from 'express';
import { auth } from '../middleware/auth';
import { hierarchyWriteLimiter } from '../middleware/rateLimiter';
import { canManageHierarchy } from '../services/hierarchyScope';
import { logActivity } from '../utils/logActivity';
import { requireModule } from '../middleware/modulePermission';
import {
  createPlant, createProject, createSite, deletePlant, deleteProject, deleteSite, getHierarchyTree, getPlant, getProject, getSite,
  listPlants, listProjects, listSites, updatePlant, updateProject, updateSite,
} from '../controllers/hierarchyController';

/**
 * /api/hierarchy — Project → Plant → Site (Phase 2B).
 * Module permissions: writes need 'Projects & Sites' (scada.hierarchy). Reads also serve the
 * cascading Project / Plant / Site filters of 4G Controllers, Fleet Provisioning and 4G Controller
 * Reports, so any one of those four modules is enough to read.
 * Reads: scoped (services/hierarchyScope.ts).
 * Writes: super_admin / admin / engineer, within scope; denials are audited.
 */
export const requireHierarchyManager = (action: string) => (req: Request, res: Response, next: NextFunction) => {
  if (req.user && req.user.isActive !== false && canManageHierarchy(req.user.role)) return next();
  if (req.user) {
    void logActivity(req.user, 'HIERARCHY_ACCESS_DENIED', 'hierarchy', undefined, req.params?.id, { action, reason: 'role_not_permitted' });
  }
  return res.status(403).json({
    error: 'Insufficient permissions',
    message: 'Only engineers and administrators can manage projects, plants and sites',
    code: 'FORBIDDEN',
  });
};

/** Modules whose screens use the hierarchy as a read-only lookup (filters / dropdowns). */
export const HIERARCHY_LOOKUP_MODULES = ['scada.hierarchy', 'scada.controllers', 'scada.provisioning', 'reports.controllers'] as const;

const router = Router();
const read = requireModule(HIERARCHY_LOOKUP_MODULES);
const write = requireModule('scada.hierarchy');
router.use(auth);

router.get('/tree', read, getHierarchyTree);

router.get('/projects', read, listProjects);
router.get('/projects/:id', read, getProject);
router.post('/projects', write, requireHierarchyManager('create_project'), hierarchyWriteLimiter, createProject);
router.patch('/projects/:id', write, requireHierarchyManager('update_project'), hierarchyWriteLimiter, updateProject);
router.delete('/projects/:id', write, requireHierarchyManager('delete_project'), hierarchyWriteLimiter, deleteProject);

router.get('/plants', read, listPlants);
router.get('/plants/:id', read, getPlant);
router.post('/plants', write, requireHierarchyManager('create_plant'), hierarchyWriteLimiter, createPlant);
router.patch('/plants/:id', write, requireHierarchyManager('update_plant'), hierarchyWriteLimiter, updatePlant);
router.delete('/plants/:id', write, requireHierarchyManager('delete_plant'), hierarchyWriteLimiter, deletePlant);

router.get('/sites', read, listSites);
router.get('/sites/:id', read, getSite);
router.post('/sites', write, requireHierarchyManager('create_site'), hierarchyWriteLimiter, createSite);
router.patch('/sites/:id', write, requireHierarchyManager('update_site'), hierarchyWriteLimiter, updateSite);
router.delete('/sites/:id', write, requireHierarchyManager('delete_site'), hierarchyWriteLimiter, deleteSite);

export default router;
