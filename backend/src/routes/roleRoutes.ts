import { Router } from 'express';
import { auth } from '../middleware/auth';
import { authorize } from '../middleware/authorize';
import { getRoles, getRole, createRole, updateRole, deleteRole } from '../controllers/roleController';

const router = Router();

// Public read (any authenticated user needs to know available roles)
router.get('/', auth, getRoles);
router.get('/:slug', auth, getRole);

// Admin-only writes (admin and super_admin)
router.post('/', auth, authorize('admin', 'super_admin'), createRole);
router.patch('/:slug', auth, authorize('admin', 'super_admin'), updateRole);
router.delete('/:slug', auth, authorize('admin', 'super_admin'), deleteRole);

export default router;
