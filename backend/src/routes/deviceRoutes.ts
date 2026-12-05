import express from 'express';
import { auth } from '../middleware/auth';
import { requireEquipmentControlRole } from '../middleware/authorize';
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

const router = express.Router();

// Authenticated — generate pair code for ESP32 onboarding
router.post('/pair/generate', auth, generatePairCode);

// Authenticated — claim an already-registered device by MAC address
router.post('/claim', auth, claimDevice);

// Public — ESP32 auto-registration (no auth, rate-limited)
router.post('/register', registerLimiter, registerDevice);

// Authenticated device routes
router.get('/', auth, getDevices);
router.get('/:id', auth, getDevice);
router.post('/', auth, createDevice);
router.put('/:id', auth, updateDevice);
router.delete('/:id', auth, deleteDevice);
router.post('/:id/control', auth, requireEquipmentControlRole('devices', 'control'), controlDevice);
router.get('/:id/history/export', auth, exportDeviceHistory);
router.get('/:id/history', auth, getDeviceHistory);

export default router; 