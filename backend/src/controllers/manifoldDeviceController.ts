import type { Request, Response } from 'express';
import { Manifold } from '../models/Manifold';
import { Valve } from '../models/Valve';
import { DEVICE_ID_REGEX } from '../services/mqttAcl';
import { verifyDeviceLogin } from '../services/mqttBrokerPolicy';
import { sendServerError } from '../utils/httpErrors';

/**
 * Settings of the manifold driven by the calling ESP32 (audit F-02): its code and valve pin map.
 * The device proves its identity with the same Device _id + API key it uses for MQTT, and only ever
 * gets its own manifold. An unknown device and a wrong key give the same answer.
 * `serverTime` (ms) is the board's clock: with it the board refuses an old, retained or repeated ON
 * by the `timestamp` of the command (esp32/spaceiot_valve_guard.h).
 *
 * @route GET /api/manifolds/device-config
 * @access Device (X-Device-Id + X-API-Key)
 */
export const getOwnManifoldConfig = async (req: Request, res: Response): Promise<void> => {
  try {
    const deviceId = (req.header('X-Device-Id') ?? '').toLowerCase();
    const apiKey = req.header('X-API-Key') ?? '';
    const known = DEVICE_ID_REGEX.test(deviceId) && apiKey.length > 0 && apiKey.length <= 256
      && (await verifyDeviceLogin(deviceId, apiKey)).ok;
    if (!known) {
      res.status(401).json({ error: 'DEVICE_UNAUTHORIZED', message: 'Unknown device or wrong API key' });
      return;
    }
    const manifold = await Manifold.findOne({ esp32DeviceId: deviceId });
    if (!manifold) {
      res.status(404).json({ error: 'MANIFOLD_NOT_FOUND', message: 'No manifold is linked to this device' });
      return;
    }
    const valves = await Valve.find({ manifoldId: manifold._id }).sort({ valveNumber: 1 });
    res.json({
      manifoldId: manifold.manifoldId,
      serverTime: Date.now(),
      valves: valves.map((v) => ({ valveNumber: v.valveNumber, esp32PinNumber: v.esp32PinNumber })),
    });
  } catch (error) {
    console.error('Error fetching manifold settings for a device:', error);
    sendServerError(res, error, 'INTERNAL_SERVER_ERROR', 'Error fetching manifold settings');
  }
};
