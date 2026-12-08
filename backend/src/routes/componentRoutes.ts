import express from 'express';
import { auth } from '../middleware/auth';
import { API_PAGE_ACCESS, requirePage } from '../middleware/pagePermission';
import * as componentController from '../controllers/componentController';

const router = express.Router();

// All routes require authentication
router.use(auth);
// Page permission (audit P2-2): users without a page that uses this API are refused.
router.use(requirePage(API_PAGE_ACCESS.components));

// CRUD Operations
router.post('/', componentController.createComponent);
router.get('/:id', componentController.getComponent);
router.put('/:id', componentController.updateComponent);
router.delete('/:id', componentController.deleteComponent);

// Maintenance Operations
router.post('/:id/maintenance', componentController.addMaintenanceRecord);
router.get('/:id/maintenance', componentController.getMaintenanceHistory);

// Bulk Operations
router.get('/manifold/:manifoldId', componentController.getManifoldComponents);

export default router;
