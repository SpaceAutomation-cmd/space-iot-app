import { Router } from 'express';
import { auth } from '../middleware/auth';
import { requireEngineeringAccess } from '../middleware/authorize';
import { hierarchyWriteLimiter } from '../middleware/rateLimiter';
import { createProvisioningToken, listProvisioningTokens, revokeProvisioningToken } from '../controllers/provisioningTokenController';

/** /api/provisioning-tokens — super_admin / admin / engineer only. Tokens are shown once. */
const router = Router();
router.use(auth, requireEngineeringAccess('provisioning', 'tokens'));
router.get('/', listProvisioningTokens);
router.post('/', hierarchyWriteLimiter, createProvisioningToken);
router.post('/:id/revoke', hierarchyWriteLimiter, revokeProvisioningToken);
export default router;
