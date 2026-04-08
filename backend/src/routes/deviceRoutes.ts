import express from 'express';
import { auth } from '../middleware/auth';
import {
  createDevice,
  getDevices,
  getDevice,
  updateDevice,
  deleteDevice,
  controlDevice,
  registerDevice,
  getDeviceHistory,
  exportDeviceHistory,
} from '../controllers/deviceController';

const router = express.Router();

// Public — ESP32 auto-registration (no auth)
router.post('/register', registerDevice);

// Authenticated device routes
router.get('/', auth, getDevices);
router.get('/:id', auth, getDevice);
router.post('/', auth, createDevice);
router.put('/:id', auth, updateDevice);
router.delete('/:id', auth, deleteDevice);
router.post('/:id/control', auth, controlDevice);
router.get('/:id/history/export', auth, exportDeviceHistory);
router.get('/:id/history', auth, getDeviceHistory);

export default router; 