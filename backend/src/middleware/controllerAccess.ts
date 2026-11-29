import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { NetworkDevice } from '../models/NetworkDevice';
import { CONTROL_ROLES, UserRole } from '../models/User';
import { logActivity } from '../utils/logActivity';

declare global {
  namespace Express {
    interface Request {
      controllerDevice?: any;
    }
  }
}

/**
 * Load a 4G controller owned by the authenticated user.
 * Not found, not owned, or not a controller → 404 (existence is never revealed).
 * Must run after `auth`.
 */
export const loadOwnedController = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(404).json({ error: 'Controller not found', code: 'NOT_FOUND' });
    }
    const device = await NetworkDevice.findOne({
      _id: id,
      owner: req.user._id,
      'controller.controllerId': { $exists: true },
    });
    if (!device) return res.status(404).json({ error: 'Controller not found', code: 'NOT_FOUND' });
    req.controllerDevice = device;
    next();
  } catch (error) {
    console.error('loadOwnedController error:', error);
    res.status(500).json({ error: 'Failed to load controller' });
  }
};

export const hasControlRole = (role: unknown): boolean => CONTROL_ROLES.includes(role as UserRole);

/**
 * Require a control role (in addition to ownership) for physical commands, provisioning,
 * credential rotation and deletion. Denials are recorded in the ActivityLog.
 */
export const requireControlRole = (action: string) => (req: Request, res: Response, next: NextFunction) => {
  if (req.user && hasControlRole(req.user.role)) return next();
  if (req.user) {
    void logActivity(req.user, 'CONTROLLER_ACCESS_DENIED', 'controllers', undefined, req.params?.id, {
      action, reason: 'role_not_permitted',
    });
  }
  return res.status(403).json({
    error: 'Insufficient permissions',
    message: 'Your role is not permitted to operate or manage 4G controllers',
    code: 'FORBIDDEN',
  });
};
