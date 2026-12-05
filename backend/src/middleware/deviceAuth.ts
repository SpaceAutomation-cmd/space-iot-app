import { Request, Response, NextFunction } from 'express';
import { WiFiConfig } from '../models/WiFiConfig';
import { API_KEY_PREFIX_LENGTH, hashApiKey, verifyApiKey } from '../utils/apiKeys';

declare global {
  namespace Express {
    interface Request {
      deviceConfig?: any;
    }
  }
}

/**
 * Middleware to authenticate device requests using API key
 * Expects 'X-API-Key' header
 */
export const deviceAuth = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const apiKey = req.header('X-API-Key');

    if (!apiKey) {
      return res.status(401).json({
        error: 'Authentication required',
        message: 'API key is missing. Please provide X-API-Key header.'
      });
    }

    if (typeof apiKey !== 'string' || apiKey.length > 256) {
      return res.status(401).json({ error: 'Invalid API key', message: 'The provided API key is not valid.' });
    }
    // Keys are stored hashed (M4). A config created before that still holds the plaintext key:
    // accept it once more and upgrade it to the hash, so provisioned devices keep working.
    let deviceConfig = await WiFiConfig.findOne({ apiKey: hashApiKey(apiKey) });
    if (!deviceConfig) {
      const legacy = await WiFiConfig.findOne({ apiKey });
      if (legacy && verifyApiKey(apiKey, legacy.apiKey) === 'legacy') {
        await WiFiConfig.updateOne({ _id: legacy._id }, { $set: { apiKey: hashApiKey(apiKey), apiKeyPrefix: apiKey.slice(0, API_KEY_PREFIX_LENGTH) } });
        deviceConfig = legacy;
      }
    }

    if (!deviceConfig) {
      return res.status(401).json({
        error: 'Invalid API key',
        message: 'The provided API key is not valid.'
      });
    }

    // Attach device config to request
    req.deviceConfig = deviceConfig;
    next();
  } catch (error) {
    console.error('Device authentication error:', error);
    res.status(500).json({
      error: 'Authentication failed',
      message: 'An error occurred during authentication.'
    });
  }
};
