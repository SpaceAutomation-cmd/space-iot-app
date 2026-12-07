import { Router } from 'express';
import { auth } from '../middleware/auth';
import { requireEngineeringAccess } from '../middleware/authorize';
import { requireModule } from '../middleware/modulePermission';
import { hierarchyWriteLimiter } from '../middleware/rateLimiter';
import { createProvisioningToken, listProvisioningTokens, revokeProvisioningToken } from '../controllers/provisioningTokenController';

/** /api/provisioning-tokens — Fleet Provisioning module + super_admin / admin / engineer. Tokens are shown once. */
const router = Router();
router.use(auth, requireModule('scada.provisioning'), requireEngineeringAccess('provisioning', 'tokens'));
router.get('/', listProvisioningTokens);
router.post('/', hierarchyWriteLimiter, createProvisioningToken);
router.post('/:id/revoke', hierarchyWriteLimiter, revokeProvisioningToken);
export default router;
