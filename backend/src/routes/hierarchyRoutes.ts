import { Request, Response, NextFunction, Router } from 'express';
import { auth } from '../middleware/auth';
import { hierarchyWriteLimiter } from '../middleware/rateLimiter';
import { canManageHierarchy } from '../services/hierarchyScope';
import { logActivity } from '../utils/logActivity';
import {
  createPlant, createProject, createSite, deletePlant, deleteProject, deleteSite, getHierarchyTree, getPlant, getProject, getSite,
  listPlants, listProjects, listSites, updatePlant, updateProject, updateSite,
} from '../controllers/hierarchyController';

/**
 * /api/hierarchy — Project → Plant → Site (Phase 2B).
 * Reads: any authenticated user, scoped (services/hierarchyScope.ts).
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

const router = Router();
router.use(auth);

router.get('/tree', getHierarchyTree);

router.get('/projects', listProjects);
router.get('/projects/:id', getProject);
router.post('/projects', requireHierarchyManager('create_project'), hierarchyWriteLimiter, createProject);
router.patch('/projects/:id', requireHierarchyManager('update_project'), hierarchyWriteLimiter, updateProject);
router.delete('/projects/:id', requireHierarchyManager('delete_project'), hierarchyWriteLimiter, deleteProject);

router.get('/plants', listPlants);
router.get('/plants/:id', getPlant);
router.post('/plants', requireHierarchyManager('create_plant'), hierarchyWriteLimiter, createPlant);
router.patch('/plants/:id', requireHierarchyManager('update_plant'), hierarchyWriteLimiter, updatePlant);
router.delete('/plants/:id', requireHierarchyManager('delete_plant'), hierarchyWriteLimiter, deletePlant);

router.get('/sites', listSites);
router.get('/sites/:id', getSite);
router.post('/sites', requireHierarchyManager('create_site'), hierarchyWriteLimiter, createSite);
router.patch('/sites/:id', requireHierarchyManager('update_site'), hierarchyWriteLimiter, updateSite);
router.delete('/sites/:id', requireHierarchyManager('delete_site'), hierarchyWriteLimiter, deleteSite);

export default router;
