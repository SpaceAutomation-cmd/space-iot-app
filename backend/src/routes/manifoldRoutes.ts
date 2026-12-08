import express from 'express';
import { auth } from '../middleware/auth';
import { API_PAGE_ACCESS, requirePage } from '../middleware/pagePermission';
import * as manifoldController from '../controllers/manifoldController';

const router = express.Router();

// All routes require authentication
router.use(auth);
// Page permission (audit P2-2): users without a page that uses this API are refused.
router.use(requirePage(API_PAGE_ACCESS.manifolds));

// CRUD Operations
router.post('/', manifoldController.createManifold);
router.get('/', manifoldController.getManifolds);
router.get('/device/:deviceId', manifoldController.getManifoldByDevice);
router.get('/:id', manifoldController.getManifold);
router.put('/:id', manifoldController.updateManifold);
router.delete('/:id', manifoldController.deleteManifold);

// Real-time & Status
router.get('/:id/status', manifoldController.getManifoldStatus);
router.get('/:id/config', manifoldController.getManifoldConfig);

// Query Operations
// Keep device query route above dynamic :id route.

export default router;
