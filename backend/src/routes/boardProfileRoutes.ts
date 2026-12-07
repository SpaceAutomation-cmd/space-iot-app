import { Router } from 'express';
import { auth } from '../middleware/auth';
import { requireEngineeringAccess } from '../middleware/authorize';
import { requireModule } from '../middleware/modulePermission';
import { hierarchyWriteLimiter } from '../middleware/rateLimiter';
import {
  cloneBoardProfile, createBoardProfile, deleteBoardProfile, getBoardProfile, listBoardProfiles, updateBoardProfile,
} from '../controllers/boardProfileController';

/**
 * /api/board-profiles — Fleet Provisioning's Board Pinout Library.
 * Read: Fleet Provisioning or 4G Controllers users (the register / credentials dialogs pick a board
 * profile to generate config.h). Writes: Fleet Provisioning + super_admin / admin / engineer (audited).
 */
const router = Router();
const read = requireModule(['scada.provisioning', 'scada.controllers']);
const write = requireModule('scada.provisioning');
router.use(auth);
router.get('/', read, listBoardProfiles);
router.get('/:id', read, getBoardProfile);
router.post('/', write, requireEngineeringAccess('board_profiles', 'create'), hierarchyWriteLimiter, createBoardProfile);
router.patch('/:id', write, requireEngineeringAccess('board_profiles', 'update'), hierarchyWriteLimiter, updateBoardProfile);
router.post('/:id/clone', write, requireEngineeringAccess('board_profiles', 'clone'), hierarchyWriteLimiter, cloneBoardProfile);
router.delete('/:id', write, requireEngineeringAccess('board_profiles', 'delete'), hierarchyWriteLimiter, deleteBoardProfile);
export default router;
