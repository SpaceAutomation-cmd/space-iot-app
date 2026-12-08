import express from 'express';
import { auth } from '../middleware/auth';
import { requireEquipmentControlRole } from '../middleware/authorize';
import { API_PAGE_ACCESS, requirePage } from '../middleware/pagePermission';
import { registerLimiter } from '../middleware/rateLimiter';
import {
  createDevice,
  getDevices,
  getDevice,
  updateDevice,
  deleteDevice,
  controlDevice,
  registerDevice,
  generatePairCode,
  claimDevice,
  getDeviceHistory,
  exportDeviceHistory,
} from '../controllers/deviceController';

/**
 * Device-facing POST /api/devices/register: ESP32 self-registration, no user auth, rate-limited
 * (registerLimiter). server.ts mounts it at /api/devices/register BEFORE CORS (devices send no
 * Origin header); it is the only route that serves registration (audit P1-5).
 */
export const deviceRegistrationRouter = express.Router();
deviceRegistrationRouter.post('/', express.json(), registerLimiter, registerDevice);

const router = express.Router();

// Every route here is for signed-in users with a page that uses ESP32 devices.
router.use(auth, requirePage(API_PAGE_ACCESS.devices));

// Generate pair code for ESP32 onboarding
router.post('/pair/generate', generatePairCode);

// Claim an already-registered device by MAC address
router.post('/claim', claimDevice);

router.get('/', getDevices);
router.get('/:id', getDevice);
router.post('/', createDevice);
router.put('/:id', updateDevice);
router.delete('/:id', deleteDevice);
router.post('/:id/control', requireEquipmentControlRole('devices', 'control'), controlDevice);
router.get('/:id/history/export', exportDeviceHistory);
router.get('/:id/history', getDeviceHistory);

export default router;
