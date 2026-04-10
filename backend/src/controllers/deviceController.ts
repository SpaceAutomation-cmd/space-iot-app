import { Request, Response } from 'express';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { Device } from '../models/Device';
import { DeviceData } from '../models/DeviceData';

// ─── Pair Code Store ──────────────────────────────────────────────────────────
// In-memory map; single-use, 10-minute expiry. Survives restarts poorly —
// acceptable for onboarding UX (user would just generate a new code).
export const pairCodes = new Map<string, { userId: string; expiresAt: number }>();

export const generatePairCode = async (req: Request, res: Response) => {
  try {
    const code = Math.random().toString(36).substring(2, 8).toUpperCase();
    pairCodes.set(code, {
      userId:    req.user._id.toString(),
      expiresAt: Date.now() + 10 * 60 * 1000, // 10 minutes
    });
    res.json({ code, expiresIn: 600 });
  } catch (error) {
    res.status(500).json({ error: 'Error generating pair code' });
  }
};

export const createDevice = async (req: Request, res: Response) => {
  try {
    let { name, type, mqttTopic } = req.body;

    // Validate the MQTT topic format
    if (!mqttTopic) {
      return res.status(400).json({ error: 'MQTT topic is required' });
    }

    // If the topic doesn't already start with "devices/", add it
    if (!mqttTopic.startsWith('devices/')) {
      console.log(`Adding 'devices/' prefix to topic: ${mqttTopic}`);
      mqttTopic = `devices/${mqttTopic}`;
    }

    console.log(`Creating device with name: ${name}, type: ${type}, topic: ${mqttTopic}`);

    const device = new Device({
      name,
      type,
      mqttTopic,
      owner: req.user._id
    });

    await device.save();
    console.log(`Device created successfully with ID: ${device._id}`);
    res.status(201).json(device);
  } catch (error) {
    console.error('Error creating device:', error);
    res.status(500).json({ error: 'Error creating device' });
  }
};

export const getDevices = async (req: Request, res: Response) => {
  try {
    const devices = await Device.find({ owner: req.user._id }).sort('-lastSeen');
    res.json(devices);
  } catch (error) {
    console.error('Error fetching devices:', error);
    res.status(500).json({ error: 'Error fetching devices' });
  }
};

export const getDevice = async (req: Request, res: Response) => {
  try {
    const device = await Device.findOne({ _id: req.params.id, owner: req.user._id });
    if (!device) {
      return res.status(404).json({ error: 'Device not found' });
    }
    res.json(device);
  } catch (error) {
    res.status(500).json({ error: 'Error fetching device' });
  }
};

export const updateDevice = async (req: Request, res: Response) => {
  try {
    const device = await Device.findOneAndUpdate(
      { _id: req.params.id, owner: req.user._id },
      req.body,
      { new: true }
    );

    if (!device) {
      return res.status(404).json({ error: 'Device not found' });
    }

    res.json(device);
  } catch (error) {
    res.status(500).json({ error: 'Error updating device' });
  }
};

export const deleteDevice = async (req: Request, res: Response) => {
  try {
    const device = await Device.findOneAndDelete({
      _id: req.params.id,
      owner: req.user._id
    });

    if (!device) {
      return res.status(404).json({ error: 'Device not found' });
    }

    res.json({ message: 'Device deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Error deleting device' });
  }
};

export const controlDevice = async (req: Request, res: Response) => {
  try {
    const { value, relay, state, setpoint } = req.body;
    const device = await Device.findOne({
      _id: req.params.id,
      owner: req.user._id
    });

    if (!device) {
      return res.status(404).json({ error: 'Device not found' });
    }

    const mqttClient = req.app.get('mqttClient');
    if (!mqttClient) {
      return res.status(503).json({ error: 'MQTT service unavailable' });
    }

    // Build the control payload — support relay toggle, setpoint, and legacy value
    let payload: Record<string, unknown>;
    if (relay !== undefined && state !== undefined) {
      payload = { relay, state };
    } else if (setpoint !== undefined) {
      payload = { setpoint };
    } else {
      payload = { value };
    }

    // Use devices/{deviceId}/control topic pattern for SCADA devices
    const controlTopic = device.macAddress
      ? `devices/${device._id}/control`
      : `${device.mqttTopic}/control`;

    mqttClient.publish(
      controlTopic,
      JSON.stringify(payload),
      { qos: 1 },
      (err?: Error) => {
        if (err) console.error('Error publishing MQTT control message:', err);
      }
    );

    device.lastSeen = new Date();
    if (value !== undefined) {
      device.lastData = { timestamp: new Date(), value: Number(value) || 0 };
      device.settings = { ...device.settings, value: Number(value) || 0 };
    }
    await device.save();

    const io = req.app.get('io');
    if (io) {
      io.to(`device_${device._id}`).emit('controlAck', { payload });
    }

    res.json({ message: 'Control command sent successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Error controlling device' });
  }
};

// POST /api/devices/register — called by ESP32 on boot (no auth required)
export const registerDevice = async (req: Request, res: Response) => {
  try {
    const { mac, firmwareVersion, ip, relayCount = 8, inputCount = 7, pairCode } = req.body;

    if (!mac) {
      return res.status(400).json({ error: 'MAC address is required' });
    }

    // Strip protocol prefix from MQTT_BROKER_URL to get bare hostname for ESP32
    const rawBrokerUrl = process.env.MQTT_BROKER_URL || '';
    const mqttBroker = rawBrokerUrl.replace(/^mqtts?:\/\//, '')
      || process.env.MQTT_BROKER_HOST
      || process.env.BACKEND_HOST
      || 'localhost';
    const mqttPort     = Number(process.env.MQTT_PORT) || 1883;
    const mqttUser     = process.env.MQTT_USERNAME || '';
    const mqttPassword = process.env.MQTT_PASSWORD || '';

    let device = await Device.findOne({ macAddress: mac }).select('+apiKey');

    if (device) {
      // Known device — update volatile fields
      device.firmwareVersion = firmwareVersion || device.firmwareVersion;
      device.ipAddress       = ip || device.ipAddress;
      device.lastSeen        = new Date();
      // Ensure mqttTopic uses _id format (migrate legacy MAC-based topics)
      const expectedTopic = `devices/${device._id}`;
      if (device.mqttTopic !== expectedTopic) {
        device.mqttTopic = expectedTopic;
      }

      // Claim ownership if a valid pair code is provided and device has no real owner
      if (pairCode) {
        const entry = pairCodes.get(String(pairCode).toUpperCase());
        if (entry && entry.expiresAt > Date.now()) {
          device.owner = new mongoose.Types.ObjectId(entry.userId);
          pairCodes.delete(String(pairCode).toUpperCase());
        }
      }

      await device.save();

      return res.json({
        deviceId:    device._id,
        apiKey:      device.apiKey,
        mqttBroker,
        mqttPort,
        mqttUser,
        mqttPassword,
      });
    }

    // New device — resolve owner from pair code (single-use, 10-minute expiry)
    let owner: mongoose.Types.ObjectId | undefined;
    if (pairCode) {
      const entry = pairCodes.get(String(pairCode).toUpperCase());
      if (entry && entry.expiresAt > Date.now()) {
        owner = new mongoose.Types.ObjectId(entry.userId);
        pairCodes.delete(String(pairCode).toUpperCase()); // single-use
      }
    }

    // New device — generate apiKey and create record
    const plainApiKey = crypto.randomBytes(32).toString('hex');
    const newId = new mongoose.Types.ObjectId();

    device = new Device({
      _id:             newId,
      name:            `ESP32-${mac.replace(/:/g, '').slice(-6)}`,
      type:            'sensor',
      mqttTopic:       `devices/${newId}`,   // matches firmware MQTT topic pattern
      ...(owner ? { owner } : {}),           // only set if valid pair code provided
      macAddress:      mac,
      apiKey:          plainApiKey,
      firmwareVersion: firmwareVersion || '',
      ipAddress:       ip || '',
      relayCount,
      inputCount,
      status:          'offline',
    });
    await device.save();

    return res.status(201).json({
      deviceId:    device._id,
      apiKey:      plainApiKey,
      mqttBroker,
      mqttPort,
      mqttUser,
      mqttPassword,
    });
  } catch (error) {
    console.error('Error registering device:', error);
    res.status(500).json({ error: 'Error registering device' });
  }
};

// POST /api/devices/claim — claim an already-registered unowned device
// Accepts: { pairCode, mac? } OR { pairCode, name? }
export const claimDevice = async (req: Request, res: Response) => {
  try {
    const { mac, name, pairCode } = req.body;
    if (!pairCode || (!mac && !name)) {
      return res.status(400).json({ error: 'pairCode and either mac or name are required' });
    }

    const entry = pairCodes.get(String(pairCode).toUpperCase());
    if (!entry || entry.expiresAt <= Date.now()) {
      return res.status(400).json({ error: 'Invalid or expired pair code. Go back and generate a new one.' });
    }
    if (entry.userId !== req.user._id.toString()) {
      return res.status(403).json({ error: 'Pair code does not belong to your account' });
    }

    let device = null;

    if (mac) {
      const normalised = String(mac).trim().toUpperCase().replace(/[^0-9A-F]/g, '');
      if (normalised.length === 12) {
        device = await Device.findOne({
          macAddress: { $regex: new RegExp(normalised.match(/.{1,2}/g)!.join('[:\\-]?'), 'i') },
        });
      }
    }

    if (!device && name) {
      device = await Device.findOne({ name: String(name).trim() });
    }

    if (!device) {
      return res.status(404).json({
        error: 'Device not found. Make sure it has connected to WiFi and registered at least once.',
      });
    }

    device.owner = new mongoose.Types.ObjectId(entry.userId);
    await device.save();
    pairCodes.delete(String(pairCode).toUpperCase());

    res.json(device);
  } catch (error) {
    res.status(500).json({ error: 'Error claiming device' });
  }
};

// GET /api/devices/:id/history
export const getDeviceHistory = async (req: Request, res: Response) => {
  try {
    const device = await Device.findOne({ _id: req.params.id, owner: req.user._id });
    if (!device) return res.status(404).json({ error: 'Device not found' });

    const { from, to, limit = '500', field } = req.query as Record<string, string>;

    const filter: Record<string, unknown> = { deviceId: device._id };
    if (from || to) {
      filter.timestamp = {};
      if (from) (filter.timestamp as Record<string, unknown>).$gte = new Date(from);
      if (to)   (filter.timestamp as Record<string, unknown>).$lte = new Date(to);
    }

    const projection = field ? { timestamp: 1, [field]: 1 } : undefined;
    const rows = await DeviceData.find(filter, projection)
      .sort({ timestamp: -1 })
      .limit(Math.min(Number(limit), 5000));

    res.json(rows);
  } catch (error) {
    res.status(500).json({ error: 'Error fetching device history' });
  }
};

// GET /api/devices/:id/history/export
export const exportDeviceHistory = async (req: Request, res: Response) => {
  try {
    const device = await Device.findOne({ _id: req.params.id, owner: req.user._id });
    if (!device) return res.status(404).json({ error: 'Device not found' });

    const rows = await DeviceData.find({ deviceId: device._id }).sort({ timestamp: 1 });

    const header = 'timestamp,pressure,setpoint,rssi,relays,inputs\n';
    const csv = rows.map(r => [
      r.timestamp.toISOString(),
      r.pressure,
      r.setpoint,
      r.rssi,
      r.relays.join(';'),
      r.inputs.join(';'),
    ].join(',')).join('\n');

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="device-${device._id}-history.csv"`);
    res.send(header + csv);
  } catch (error) {
    res.status(500).json({ error: 'Error exporting device history' });
  }
};
