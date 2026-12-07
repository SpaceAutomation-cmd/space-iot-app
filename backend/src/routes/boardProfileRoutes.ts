import { Router } from 'express';
import { auth } from '../middleware/auth';
import { requireEngineeringAccess } from '../middleware/authorize';
import { hierarchyWriteLimiter } from '../middleware/rateLimiter';
import {
  cloneBoardProfile, createBoardProfile, deleteBoardProfile, getBoardProfile, listBoardProfiles, updateBoardProfile,
} from '../controllers/boardProfileController';

/** /api/board-profiles — read: authenticated users; writes: super_admin / admin / engineer (audited). */
const router = Router();
router.use(auth);
router.get('/', listBoardProfiles);
router.get('/:id', getBoardProfile);
router.post('/', requireEngineeringAccess('board_profiles', 'create'), hierarchyWriteLimiter, createBoardProfile);
router.patch('/:id', requireEngineeringAccess('board_profiles', 'update'), hierarchyWriteLimiter, updateBoardProfile);
router.post('/:id/clone', requireEngineeringAccess('board_profiles', 'clone'), hierarchyWriteLimiter, cloneBoardProfile);
router.delete('/:id', requireEngineeringAccess('board_profiles', 'delete'), hierarchyWriteLimiter, deleteBoardProfile);
export default router;
