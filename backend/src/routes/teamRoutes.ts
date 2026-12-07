import { Router } from 'express';
import { auth } from '../middleware/auth';
import { authorize } from '../middleware/authorize';
import { getTeams, getTeam, createTeam, updateTeam, addTeamMember, removeTeamMember, deleteTeam } from '../controllers/teamController';

const router = Router();

router.use(auth);

router.get('/', getTeams);
router.get('/:id', getTeam);
router.post('/', authorize('admin', 'super_admin'), createTeam);
router.patch('/:id', authorize('admin', 'super_admin'), updateTeam);
router.post('/:id/members', authorize('admin', 'super_admin'), addTeamMember);
router.delete('/:id/members/:userId', authorize('admin', 'super_admin'), removeTeamMember);
router.delete('/:id', authorize('admin', 'super_admin'), deleteTeam);

export default router;
