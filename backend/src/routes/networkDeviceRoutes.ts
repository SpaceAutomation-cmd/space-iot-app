import { Router } from 'express';
import { auth } from '../middleware/auth';
import { API_PAGE_ACCESS, requirePage } from '../middleware/pagePermission';
import {
  getNetworkDevices,
  getNetworkDeviceStats,
  getNetworkDevice,
  createNetworkDevice,
  updateNetworkDevice,
  deleteNetworkDevice,
  updateNetworkDeviceStatus,
} from '../controllers/networkDeviceController';

const router = Router();

// All routes require authentication
router.use(auth);
// Page permission (audit P2-2): users without a page that uses this API are refused.
router.use(requirePage(API_PAGE_ACCESS.networkDevices));

// Static routes MUST come before dynamic /:id routes
router.get('/stats', getNetworkDeviceStats);
router.get('/', getNetworkDevices);
router.post('/', createNetworkDevice);
router.get('/:id', getNetworkDevice);
router.put('/:id', updateNetworkDevice);
router.delete('/:id', deleteNetworkDevice);
router.patch('/:id/status', updateNetworkDeviceStatus);

export default router;
