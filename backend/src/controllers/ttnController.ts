/**
 * TTN Controller
 * Handles API requests for TTN integration
 */

import { Request, Response } from 'express';
import crypto from 'crypto';
import { objectsToXlsx } from '../services/reports/reportTable';
import { TTNApplication } from '../models/TTNApplication';
import { TTNDevice } from '../models/TTNDevice';
import { TTNUplink } from '../models/TTNUplink';
import { TTNDownlink } from '../models/TTNDownlink';
import { TTNGateway } from '../models/TTNGateway';
import { ttnService, createTTNClient, TTNConfig, TTNAuthError, TTNRateLimitError, TTNNetworkError, TTNCreateDeviceConfig } from '../services/ttnService';
import { ttnMqttService } from '../services/ttnMqttService';
import { logActivity } from '../utils/logActivity';
import { ownerListParams, setListHeaders } from '../utils/queryParams';

/**
 * Map TTN service errors to appropriate HTTP responses
 */
function handleTTNError(res: Response, error: unknown, fallbackMessage: string) {
  if (error instanceof TTNAuthError) {
    return res.status(401).json({ error: error.message });
  }
  if (error instanceof TTNRateLimitError) {
    return res.status(429).json({ error: error.message });
  }
  if (error instanceof TTNNetworkError) {
    return res.status(502).json({ error: error.message });
  }
  const message = error instanceof Error ? error.message : fallbackMessage;
  return res.status(500).json({ error: message });
}

/**
 * Get all TTN applications for the current user
 */
export const getApplications = async (req: Request, res: Response) => {
  try {
    // Capped and pageable (L-06): ?page=&limit=, totals in X-Total-Count / X-Page / X-Limit.
    const { page, limit, skip } = ownerListParams(req.query);
    const filter = { owner: req.user._id };
    const [applications, total] = await Promise.all([
      TTNApplication.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
      TTNApplication.countDocuments(filter),
    ]);
    setListHeaders(res, total, page, limit);
    res.json(applications);
  } catch (error) {
    console.error('Error fetching TTN applications:', error);
    res.status(500).json({ error: 'Failed to fetch applications' });
  }
};

/**
 * Get a specific TTN application
 */
export const getApplication = async (req: Request, res: Response) => {
  try {
    const application = await TTNApplication.findOne({
      _id: req.params.id,
      owner: req.user._id,
    });

    if (!application) {
      return res.status(404).json({ error: 'Application not found' });
    }

    res.json(application);
  } catch (error) {
    console.error('Error fetching TTN application:', error);
    res.status(500).json({ error: 'Failed to fetch application' });
  }
};

/**
 * Create/register a TTN application
 */
export const createApplication = async (req: Request, res: Response) => {
  try {
    const { applicationId, name, description, ttnRegion, apiKey } = req.body;

    // Check if application already exists
    const existing = await TTNApplication.findOne({ applicationId });
    if (existing) {
      return res.status(400).json({ error: 'Application already registered' });
    }

    // Verify connection to TTN
    const config: TTNConfig = {
      region: ttnRegion || 'eu1',
      applicationId,
      apiKey,
    };

    const ttn = createTTNClient(config);

    try {
      const ttnApp = await ttn.getApplication();
      if (!ttnApp) {
        return res.status(400).json({ error: 'Could not verify TTN application. Check your API key and application ID.' });
      }
    } catch (ttnError: unknown) {
      return handleTTNError(res, ttnError, 'TTN connection failed');
    }

    // Generate webhook secret
    const webhookSecret = ttnService.generateWebhookSecret();

    // Create application in database
    const application = new TTNApplication({
      applicationId,
      name: name || applicationId,
      description,
      owner: req.user._id,
      ttnRegion: ttnRegion || 'eu1',
      webhookSecret,
      isActive: true,
    });

    // Encrypt and store the API key
    application.setApiKey(apiKey);
    await application.save();

    // Connect MQTT for this app immediately
    try {
      await ttnMqttService.connect({
        region: ttnRegion || 'eu1',
        applicationId,
        apiKey,
      });
      console.log(`[TTN] MQTT connected for new application: ${applicationId}`);
    } catch (mqttErr) {
      console.warn(`[TTN] MQTT connection failed for ${applicationId}:`, mqttErr);
    }

    res.status(201).json({
      success: true,
      application,
      webhookUrl: `${process.env.BACKEND_URL || 'http://localhost:5000'}/api/ttn/webhook/${applicationId}`,
      webhookSecret,
      message: 'Application registered. API key saved securely.',
    });
  } catch (error) {
    console.error('Error creating TTN application:', error);
    res.status(500).json({ error: 'Failed to create application' });
  }
};

/**
 * Update a TTN application
 */
export const updateApplication = async (req: Request, res: Response) => {
  try {
    const { name, description, isActive } = req.body;

    const application = await TTNApplication.findOneAndUpdate(
      { _id: req.params.id, owner: req.user._id },
      { $set: { name, description, isActive } },
      { returnDocument: 'after' }
    );

    if (!application) {
      return res.status(404).json({ error: 'Application not found' });
    }

    res.json(application);
  } catch (error) {
    console.error('Error updating TTN application:', error);
    res.status(500).json({ error: 'Failed to update application' });
  }
};

/**
 * Update the API key for a TTN application
 */
export const updateApiKey = async (req: Request, res: Response) => {
  try {
    const { apiKey } = req.body;

    if (!apiKey) {
      return res.status(400).json({ error: 'API key is required' });
    }

    const application = await TTNApplication.findOne({
      _id: req.params.id,
      owner: req.user._id,
    }).select('+apiKeyEncrypted');

    if (!application) {
      return res.status(404).json({ error: 'Application not found' });
    }

    // Verify the new key with TTN
    const config: TTNConfig = {
      region: application.ttnRegion,
      applicationId: application.applicationId,
      apiKey,
    };

    const ttn = createTTNClient(config);

    try {
      const ttnApp = await ttn.getApplication();
      if (!ttnApp) {
        return res.status(400).json({ error: 'Could not verify TTN application with new API key.' });
      }
    } catch (ttnError: unknown) {
      return handleTTNError(res, ttnError, 'TTN verification failed with new key');
    }

    // Store the new key
    application.setApiKey(apiKey);
    await application.save();

    // Reconnect MQTT with new key
    ttnMqttService.disconnect(application.applicationId);
    try {
      await ttnMqttService.connect({
        region: application.ttnRegion,
        applicationId: application.applicationId,
        apiKey,
      });
    } catch (mqttErr) {
      console.warn(`[TTN] MQTT reconnect failed for ${application.applicationId}:`, mqttErr);
    }

    res.json({ success: true, message: 'API key updated successfully' });
  } catch (error) {
    console.error('Error updating TTN API key:', error);
    res.status(500).json({ error: 'Failed to update API key' });
  }
};

/**
 * Delete a TTN application
 */
export const deleteApplication = async (req: Request, res: Response) => {
  try {
    // First find the application to get applicationId
    const application = await TTNApplication.findOne({
      _id: req.params.id,
      owner: req.user._id,
    });

    if (!application) {
      return res.status(404).json({ error: 'Application not found' });
    }

    const appId = application.applicationId;

    // Disconnect MQTT for this app
    ttnMqttService.disconnect(appId);

    // Delete the application
    await TTNApplication.deleteOne({ _id: req.params.id });

    // Also delete associated devices, uplinks, downlinks, and gateways
    await Promise.all([
      TTNDevice.deleteMany({ applicationId: appId, owner: req.user._id }),
      TTNUplink.deleteMany({ applicationId: appId, owner: req.user._id }),
      TTNDownlink.deleteMany({ applicationId: appId, owner: req.user._id }),
      TTNGateway.deleteMany({ applicationId: appId, owner: req.user._id }),
    ]);

    res.json({ success: true, message: 'Application and associated data deleted' });
  } catch (error) {
    console.error('Error deleting TTN application:', error);
    res.status(500).json({ error: 'Failed to delete application' });
  }
};

/**
 * Sync devices from TTN
 */
export const syncDevices = async (req: Request, res: Response) => {
  try {
    const { applicationId } = req.body;

    const application = await TTNApplication.findOne({
      applicationId,
      owner: req.user._id,
    }).select('+apiKeyEncrypted');

    if (!application) {
      return res.status(404).json({ error: 'Application not found' });
    }

    // Use stored key; fall back to request body for backward compat
    const apiKey = application.getApiKey() || req.body.apiKey;
    if (!apiKey) {
      return res.status(400).json({ error: 'No API key available. Please update the API key for this application.' });
    }

    // Initialize TTN service
    const config: TTNConfig = {
      region: application.ttnRegion,
      applicationId,
      apiKey,
    };

    const ttn = createTTNClient(config);

    // Fetch devices from TTN
    let ttnDevices;
    try {
      ttnDevices = await ttn.getDevices();
    } catch (ttnError: unknown) {
      return handleTTNError(res, ttnError, 'Failed to fetch devices from TTN');
    }

    // Sync devices to database
    const syncedDevices = [];
    for (const ttnDevice of ttnDevices) {
      const deviceData = {
        deviceId: ttnDevice.ids.device_id,
        applicationId,
        owner: req.user._id,
        name: ttnDevice.name || ttnDevice.ids.device_id,
        description: ttnDevice.description,
        devEui: ttnDevice.ids.dev_eui,
        joinEui: ttnDevice.ids.join_eui,
        devAddr: ttnDevice.ids.dev_addr,
        attributes: ttnDevice.attributes,
      };

      const device = await TTNDevice.findOneAndUpdate(
        { deviceId: ttnDevice.ids.device_id, applicationId },
        { $set: deviceData },
        { upsert: true, returnDocument: 'after' }
      );

      syncedDevices.push(device);
    }

    // Update last sync time
    application.lastSync = new Date();
    await application.save();

    res.json({
      success: true,
      syncedCount: syncedDevices.length,
      devices: syncedDevices,
    });
  } catch (error) {
    console.error('Error syncing TTN devices:', error);
    res.status(500).json({ error: 'Failed to sync devices' });
  }
};

/**
 * Get all devices for an application
 */
export const getDevices = async (req: Request, res: Response) => {
  try {
    const { applicationId } = req.params;
    const ownerId = req.user._id;

    // Backfill missing connectedSince using the first successful uplink timestamp.
    const devicesMissingConnectedSince = await TTNDevice.find({
      applicationId,
      owner: ownerId,
      $or: [{ connectedSince: { $exists: false } }, { connectedSince: null }],
    }).select('deviceId').lean();

    if (devicesMissingConnectedSince.length > 0) {
      const deviceIds = devicesMissingConnectedSince
        .map((d) => d.deviceId)
        .filter(Boolean);

      if (deviceIds.length > 0) {
        const firstUplinks = await TTNUplink.aggregate([
          {
            $match: {
              applicationId,
              owner: ownerId,
              deviceId: { $in: deviceIds },
            },
          },
          {
            $group: {
              _id: '$deviceId',
              firstSeen: { $min: '$receivedAt' },
            },
          },
        ]);

        if (firstUplinks.length > 0) {
          await TTNDevice.bulkWrite(
            firstUplinks.map((entry) => ({
              updateOne: {
                filter: {
                  applicationId,
                  owner: ownerId,
                  deviceId: entry._id,
                  $or: [{ connectedSince: { $exists: false } }, { connectedSince: null }],
                },
                update: { $set: { connectedSince: entry.firstSeen } },
              },
            }))
          );
        }
      }
    }

    const devices = await TTNDevice.find({
      applicationId,
      owner: ownerId,
    }).sort({ lastSeen: -1 });

    // Correct stale isOnline values based on lastSeen timestamp
    // (MQTT offline timers are lost on server restart)
    const OFFLINE_THRESHOLD_MS = 60 * 60 * 1000; // 60 minutes
    const now = Date.now();
    const correctedDevices = await Promise.all(
      devices.map(async (device) => {
        const shouldBeOnline = !!(device.lastSeen && now - device.lastSeen.getTime() < OFFLINE_THRESHOLD_MS);
        if (device.isOnline !== shouldBeOnline) {
          device.isOnline = shouldBeOnline;
          await TTNDevice.updateOne({ _id: device._id }, { $set: { isOnline: shouldBeOnline } });
        }
        return device;
      })
    );

    res.json(correctedDevices);
  } catch (error) {
    console.error('Error fetching TTN devices:', error);
    res.status(500).json({ error: 'Failed to fetch devices' });
  }
};

/**
 * Update a device name/description — syncs to TTN and local DB
 */
export const updateDevice = async (req: Request, res: Response) => {
  try {
    const { applicationId, deviceId } = req.params;
    const { name, description, displayName } = req.body;

    const device = await TTNDevice.findOne({ deviceId, applicationId, owner: req.user._id });
    if (!device) {
      return res.status(404).json({ error: 'Device not found' });
    }

    // Build local update fields
    const localUpdate: Record<string, unknown> = {};
    if (name !== undefined) localUpdate.name = name;
    if (description !== undefined) localUpdate.description = description;
    if (displayName !== undefined) localUpdate.displayName = displayName;

    // Sync name/description to TTN if provided
    let ttnSynced = false;
    if (name !== undefined) {
      const application = await TTNApplication.findOne({
        applicationId,
        owner: req.user._id,
      }).select('+apiKeyEncrypted');

      if (application) {
        const apiKey = application.getApiKey();
        if (apiKey) {
          const ttn = createTTNClient({ region: application.ttnRegion, applicationId, apiKey });
          try {
            await ttn.updateDeviceName(deviceId, name, description);
            ttnSynced = true;
            console.log(`[TTN] Device ${deviceId} name updated on TTN`);
          } catch (ttnErr) {
            // Non-fatal: TTN sync failed but we still update locally
            console.warn(`[TTN] Name sync failed for ${deviceId}:`, ttnErr);
          }
        }
      }
    }

    const updated = await TTNDevice.findOneAndUpdate(
      { deviceId, applicationId, owner: req.user._id },
      { $set: localUpdate },
      { returnDocument: 'after' }
    );

    res.json({
      ...updated?.toObject(),
      ttnSynced,
    });
  } catch (error) {
    console.error('Error updating TTN device:', error);
    res.status(500).json({ error: 'Failed to update device' });
  }
};

/**
 * Get a specific device
 */
export const getDevice = async (req: Request, res: Response) => {
  try {
    const { applicationId, deviceId } = req.params;

    const device = await TTNDevice.findOne({
      deviceId,
      applicationId,
      owner: req.user._id,
    });

    if (!device) {
      return res.status(404).json({ error: 'Device not found' });
    }

    res.json(device);
  } catch (error) {
    console.error('Error fetching TTN device:', error);
    res.status(500).json({ error: 'Failed to fetch device' });
  }
};

/**
 * Create a new LoRaWAN device on TTN and in the local database
 */
export const createDevice = async (req: Request, res: Response) => {
  try {
    const { applicationId } = req.params;
    const { deviceId, name, description, devEui, joinEui, appKey, lorawanVersion, phyVersion, frequencyPlanId } = req.body;

    if (!deviceId || !name || !devEui || !joinEui) {
      return res.status(400).json({ error: 'deviceId, name, devEui, and joinEui are required' });
    }

    // Validate EUI format (16 hex chars)
    const euiRegex = /^[0-9A-Fa-f]{16}$/;
    if (!euiRegex.test(devEui)) {
      return res.status(400).json({ error: 'devEui must be 16 hexadecimal characters' });
    }
    if (!euiRegex.test(joinEui)) {
      return res.status(400).json({ error: 'joinEui must be 16 hexadecimal characters' });
    }
    if (appKey && !/^[0-9A-Fa-f]{32}$/.test(appKey)) {
      return res.status(400).json({ error: 'appKey must be 32 hexadecimal characters' });
    }

    // Check for duplicate deviceId in local DB
    const existing = await TTNDevice.findOne({ deviceId, applicationId });
    if (existing) {
      return res.status(409).json({ error: `Device "${deviceId}" already exists in this application` });
    }

    // Get application with API key
    const application = await TTNApplication.findOne({
      applicationId,
      owner: req.user._id,
    }).select('+apiKeyEncrypted');

    if (!application) {
      return res.status(404).json({ error: 'Application not found' });
    }

    const apiKey = application.getApiKey();
    if (!apiKey) {
      return res.status(400).json({ error: 'No API key available. Please update the API key for this application.' });
    }

    // Initialize TTN service
    const ttn = createTTNClient({ region: application.ttnRegion, applicationId, apiKey });

    // Create on TTN
    const deviceConfig: TTNCreateDeviceConfig = {
      deviceId,
      name,
      description,
      devEui,
      joinEui,
      appKey,
      lorawanVersion,
      phyVersion,
      frequencyPlanId,
    };

    let ttnDevice;
    try {
      ttnDevice = await ttn.createDevice(deviceConfig);
    } catch (ttnError: unknown) {
      return handleTTNError(res, ttnError, 'Failed to create device on TTN');
    }

    // Create in local database
    const device = new TTNDevice({
      deviceId,
      applicationId,
      owner: req.user._id,
      name,
      description,
      devEui: devEui.toUpperCase(),
      joinEui: joinEui.toUpperCase(),
      lorawanVersion: lorawanVersion || 'MAC_V1_0_3',
      lorawanPhyVersion: phyVersion || 'PHY_V1_0_3_REV_A',
      isOnline: false,
      metrics: { totalUplinks: 0, totalDownlinks: 0 },
    });

    await device.save();

    res.status(201).json({
      success: true,
      device,
      ttnDevice,
      message: `Device "${deviceId}" created successfully on TTN and registered locally.`,
    });
  } catch (error) {
    console.error('Error creating TTN device:', error);
    res.status(500).json({ error: 'Failed to create device' });
  }
};

/**
 * Delete a device from TTN and from the local database
 */
export const deleteTTNDevice = async (req: Request, res: Response) => {
  try {
    const { applicationId, deviceId } = req.params;

    // Find device to ensure ownership
    const device = await TTNDevice.findOne({ deviceId, applicationId, owner: req.user._id });
    if (!device) {
      return res.status(404).json({ error: 'Device not found' });
    }

    // Get application with API key
    const application = await TTNApplication.findOne({
      applicationId,
      owner: req.user._id,
    }).select('+apiKeyEncrypted');

    if (!application) {
      return res.status(404).json({ error: 'Application not found' });
    }

    const apiKey = application.getApiKey();
    if (!apiKey) {
      return res.status(400).json({ error: 'No API key available. Please update the API key for this application.' });
    }

    // Initialize TTN service and delete from TTN
    const ttn = createTTNClient({ region: application.ttnRegion, applicationId, apiKey });

    try {
      await ttn.deleteDevice(deviceId);
    } catch (ttnError: unknown) {
      // Log TTN error but continue to delete locally if it's a 404 (already gone)
      if (ttnError instanceof Error && ttnError.message.includes('404')) {
        console.warn(`[TTN] Device ${deviceId} not found on TTN, removing from local DB only`);
      } else {
        return handleTTNError(res, ttnError, 'Failed to delete device from TTN');
      }
    }

    // Delete from local database (device + uplinks + downlinks)
    await Promise.all([
      TTNDevice.deleteOne({ deviceId, applicationId }),
      TTNUplink.deleteMany({ deviceId, applicationId }),
      TTNDownlink.deleteMany({ deviceId, applicationId }),
    ]);

    res.json({
      success: true,
      message: `Device "${deviceId}" deleted from TTN and local database.`,
    });
  } catch (error) {
    console.error('Error deleting TTN device:', error);
    res.status(500).json({ error: 'Failed to delete device' });
  }
};

/**
 * Get uplinks for a device
 */
export const getUplinks = async (req: Request, res: Response) => {
  try {
    const { applicationId, deviceId: routeDeviceId } = req.params;
    const { limit = 50, offset = 0, startDate, endDate, gatewayId, deviceId: queryDeviceId } = req.query;
    const deviceId = routeDeviceId || queryDeviceId;

    const query: Record<string, unknown> = {
      applicationId,
      owner: req.user._id,
    };

    if (deviceId && deviceId !== 'all') {
      query.deviceId = deviceId;
    }

    if (gatewayId) {
      query.gatewayId = gatewayId;
    }

    if (startDate || endDate) {
      query.receivedAt = {};
      if (startDate) (query.receivedAt as Record<string, unknown>).$gte = new Date(startDate as string);
      if (endDate) (query.receivedAt as Record<string, unknown>).$lte = new Date(endDate as string);
    }

    const uplinks = await TTNUplink.find(query)
      .sort({ receivedAt: -1 })
      .skip(Number(offset))
      .limit(Number(limit));

    const total = await TTNUplink.countDocuments(query);

    res.json({
      uplinks,
      total,
      limit: Number(limit),
      offset: Number(offset),
    });
  } catch (error) {
    console.error('Error fetching TTN uplinks:', error);
    res.status(500).json({ error: 'Failed to fetch uplinks' });
  }
};

/**
 * Send a downlink to a device
 */
export const sendDownlink = async (req: Request, res: Response) => {
  try {
    const { applicationId, deviceId } = req.params;
    const { fPort, payload, confirmed, priority } = req.body;

    // Verify device exists and belongs to user
    const device = await TTNDevice.findOne({
      deviceId,
      applicationId,
      owner: req.user._id,
    });

    if (!device) {
      return res.status(404).json({ error: 'Device not found' });
    }

    // Get application for region + stored key
    const application = await TTNApplication.findOne({
      applicationId,
      owner: req.user._id,
    }).select('+apiKeyEncrypted');

    if (!application) {
      return res.status(404).json({ error: 'Application not found' });
    }

    // Use stored key; fall back to request body for backward compat
    const apiKey = application.getApiKey() || req.body.apiKey;
    if (!apiKey) {
      return res.status(400).json({ error: 'No API key available. Please update the API key for this application.' });
    }

    // Initialize TTN service
    const config: TTNConfig = {
      region: application.ttnRegion,
      applicationId,
      apiKey,
    };

    const ttn = createTTNClient(config);

    // Generate correlation ID
    const correlationId = `dl-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

    // Create downlink record
    const downlink = new TTNDownlink({
      deviceId,
      applicationId,
      owner: req.user._id,
      fPort: fPort || 1,
      payload, // Should be Base64 encoded
      confirmed: confirmed || false,
      priority: priority || 'NORMAL',
      correlationId,
      status: 'PENDING',
      createdBy: req.user._id,
    });

    await downlink.save();

    // Send to TTN
    try {
      await ttn.sendDownlink({
        deviceId,
        fPort: fPort || 1,
        payload,
        confirmed: confirmed || false,
        priority: priority || 'NORMAL',
        correlationId,
      });

      // Update status to scheduled
      downlink.status = 'SCHEDULED';
      downlink.scheduledAt = new Date();
      await downlink.save();

      // Emit real-time update
      const io = req.app.get('io');
      if (io) {
        io.to(`ttn-${applicationId}`).emit('ttnDownlinkScheduled', {
          deviceId,
          applicationId,
          correlationId,
          timestamp: new Date(),
        });
      }

      void logActivity(req.user, 'TTN_DOWNLINK_SENT', 'ttn', deviceId, String(device._id), {
        applicationId, deviceId, fPort: fPort || 1, payload, confirmed: confirmed || false, priority: priority || 'NORMAL', correlationId, status: 'SCHEDULED',
      });
      res.json({
        success: true,
        downlink,
        message: 'Downlink scheduled successfully',
      });
    } catch (ttnError: unknown) {
      downlink.status = 'FAILED';
      downlink.failedAt = new Date();
      downlink.failureReason = ttnError instanceof Error ? ttnError.message : 'Unknown error';
      await downlink.save();
      void logActivity(req.user, 'TTN_DOWNLINK_FAILED', 'ttn', deviceId, String(device._id), {
        applicationId, deviceId, fPort: fPort || 1, payload, correlationId, status: 'FAILED',
      });

      return handleTTNError(res, ttnError, 'Failed to send downlink');
    }
  } catch (error) {
    console.error('Error sending TTN downlink:', error);
    res.status(500).json({ error: 'Failed to send downlink' });
  }
};

/**
 * Get downlink history for a device
 */
export const getDownlinks = async (req: Request, res: Response) => {
  try {
    const { applicationId, deviceId: routeDeviceId } = req.params;
    const { limit = 50, offset = 0, startDate, endDate, deviceId: queryDeviceId } = req.query;
    const deviceId = routeDeviceId || queryDeviceId;

    const query: Record<string, unknown> = {
      applicationId,
      owner: req.user._id,
    };

    if (deviceId && deviceId !== 'all') {
      query.deviceId = deviceId;
    }

    if (startDate || endDate) {
      query.createdAt = {};
      if (startDate) (query.createdAt as Record<string, unknown>).$gte = new Date(startDate as string);
      if (endDate) (query.createdAt as Record<string, unknown>).$lte = new Date(endDate as string);
    }

    const downlinks = await TTNDownlink.find(query)
      .sort({ createdAt: -1 })
      .skip(Number(offset))
      .limit(Number(limit));

    const total = await TTNDownlink.countDocuments(query);

    res.json({
      downlinks,
      total,
      limit: Number(limit),
      offset: Number(offset),
    });
  } catch (error) {
    console.error('Error fetching TTN downlinks:', error);
    res.status(500).json({ error: 'Failed to fetch downlinks' });
  }
};

/**
 * Get TTN statistics for dashboard
 */
export const getStats = async (req: Request, res: Response) => {
  try {
    const { applicationId } = req.params;
    const { period = '24h', startDate: startDateParam, endDate: endDateParam } = req.query;

    // Calculate time range — explicit dates override period
    const now = new Date();
    const endDate: Date = endDateParam ? new Date(endDateParam as string) : now;
    let startDate: Date;
    if (startDateParam) {
      startDate = new Date(startDateParam as string);
    } else {
      switch (period) {
        case '1h':
          startDate = new Date(now.getTime() - 60 * 60 * 1000);
          break;
        case '24h':
          startDate = new Date(now.getTime() - 24 * 60 * 60 * 1000);
          break;
        case '7d':
          startDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
          break;
        case '30d':
          startDate = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
          break;
        default:
          startDate = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      }
    }

    const baseQuery = {
      applicationId,
      owner: req.user._id,
    };

    // Get counts
    const [
      totalDevices,
      onlineDevices,
      totalUplinks,
      recentUplinks,
      totalDownlinks,
      pendingDownlinks,
      totalGateways,
      onlineGateways,
    ] = await Promise.all([
      TTNDevice.countDocuments(baseQuery),
      TTNDevice.countDocuments({ ...baseQuery, isOnline: true }),
      TTNUplink.countDocuments(baseQuery),
      TTNUplink.countDocuments({ ...baseQuery, receivedAt: { $gte: startDate, $lte: endDate } }),
      TTNDownlink.countDocuments(baseQuery),
      TTNDownlink.countDocuments({ ...baseQuery, status: { $in: ['PENDING', 'SCHEDULED'] } }),
      TTNGateway.countDocuments(baseQuery),
      TTNGateway.countDocuments({ ...baseQuery, isOnline: true }),
    ]);

    // Time series format based on period
    const timeFormat = period === '1h' ? '%Y-%m-%d %H:%M' : '%Y-%m-%d %H:00';

    // Run all aggregation pipelines in parallel
    const [
      uplinkTimeSeries,
      topDevices,
      downlinkTimeSeries,
      sfDistribution,
      downlinkStatusBreakdown,
      gatewayTraffic,
      hourlyHeatmap,
      frequencyDistribution,
    ] = await Promise.all([
      // Uplink time series
      TTNUplink.aggregate([
        { $match: { applicationId, receivedAt: { $gte: startDate, $lte: endDate } } },
        {
          $group: {
            _id: { $dateToString: { format: timeFormat, date: '$receivedAt' } },
            count: { $sum: 1 },
            avgRssi: { $avg: '$rssi' },
            avgSnr: { $avg: '$snr' },
          },
        },
        { $sort: { _id: 1 } },
      ]),

      // Top devices by uplink count
      TTNUplink.aggregate([
        { $match: { applicationId, receivedAt: { $gte: startDate, $lte: endDate } } },
        {
          $group: {
            _id: '$deviceId',
            uplinkCount: { $sum: 1 },
            lastSeen: { $max: '$receivedAt' },
            avgRssi: { $avg: '$rssi' },
            avgSnr: { $avg: '$snr' },
          },
        },
        { $sort: { uplinkCount: -1 } },
        { $limit: 10 },
      ]),

      // Downlink time series
      TTNDownlink.aggregate([
        { $match: { applicationId, owner: req.user._id, createdAt: { $gte: startDate, $lte: endDate } } },
        {
          $group: {
            _id: { $dateToString: { format: timeFormat, date: '$createdAt' } },
            count: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
      ]),

      // Spreading Factor distribution
      TTNUplink.aggregate([
        { $match: { applicationId, spreadingFactor: { $exists: true }, receivedAt: { $gte: startDate, $lte: endDate } } },
        {
          $group: {
            _id: '$spreadingFactor',
            count: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
      ]),

      // Downlink status breakdown
      TTNDownlink.aggregate([
        { $match: { applicationId, owner: req.user._id, createdAt: { $gte: startDate, $lte: endDate } } },
        {
          $group: {
            _id: '$status',
            count: { $sum: 1 },
          },
        },
        { $sort: { count: -1 } },
      ]),

      // Per-gateway traffic (top 10)
      TTNUplink.aggregate([
        { $match: { applicationId, gatewayId: { $exists: true, $ne: null }, receivedAt: { $gte: startDate, $lte: endDate } } },
        {
          $group: {
            _id: '$gatewayId',
            count: { $sum: 1 },
            avgRssi: { $avg: '$rssi' },
            avgSnr: { $avg: '$snr' },
          },
        },
        { $sort: { count: -1 } },
        { $limit: 10 },
      ]),

      // Hourly message heatmap (0-23)
      TTNUplink.aggregate([
        { $match: { applicationId, receivedAt: { $gte: startDate, $lte: endDate } } },
        {
          $group: {
            _id: { $hour: '$receivedAt' },
            count: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
      ]),

      // Frequency distribution
      TTNUplink.aggregate([
        { $match: { applicationId, receivedAt: { $gte: startDate }, frequency: { $exists: true, $gt: 0 } } },
        {
          $group: {
            _id: '$frequency',
            count: { $sum: 1 },
          },
        },
        { $sort: { count: -1 } },
      ]),
    ]);

    res.json({
      summary: {
        totalDevices,
        onlineDevices,
        offlineDevices: totalDevices - onlineDevices,
        totalUplinks,
        recentUplinks,
        totalDownlinks,
        pendingDownlinks,
        totalGateways,
        onlineGateways,
      },
      uplinkTimeSeries,
      topDevices,
      downlinkTimeSeries,
      sfDistribution,
      downlinkStatusBreakdown,
      gatewayTraffic,
      hourlyHeatmap,
      frequencyDistribution,
      period,
    });
  } catch (error) {
    console.error('Error fetching TTN stats:', error);
    res.status(500).json({ error: 'Failed to fetch stats' });
  }
};

/**
 * Get all gateways for an application
 */
export const getGateways = async (req: Request, res: Response) => {
  try {
    const { applicationId } = req.params;

    const gateways = await TTNGateway.find({
      applicationId,
      owner: req.user._id,
    }).sort({ lastSeen: -1 });

    // Gateways have no independent offline timers — their isOnline is only updated when
    // device uplinks pass through them. Use a 7-day window: a gateway seen within the
    // last 7 days is assumed online (gateways are always-on infrastructure and we have
    // no TTN-level heartbeat subscription to detect when they disconnect).
    const GATEWAY_OFFLINE_THRESHOLD_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
    const now = Date.now();
    const correctedGateways = await Promise.all(
      gateways.map(async (gw) => {
        const shouldBeOnline = !!(gw.lastSeen && now - gw.lastSeen.getTime() < GATEWAY_OFFLINE_THRESHOLD_MS);
        if (gw.isOnline !== shouldBeOnline) {
          gw.isOnline = shouldBeOnline;
          await TTNGateway.updateOne({ _id: gw._id }, { $set: { isOnline: shouldBeOnline } });
        }
        return gw;
      })
    );

    res.json(correctedGateways);
  } catch (error) {
    console.error('Error fetching TTN gateways:', error);
    res.status(500).json({ error: 'Failed to fetch gateways' });
  }
};

/**
 * Get a specific gateway
 */
export const getGateway = async (req: Request, res: Response) => {
  try {
    const { applicationId, gatewayId } = req.params;

    const gateway = await TTNGateway.findOne({
      gatewayId,
      applicationId,
      owner: req.user._id,
    });

    if (!gateway) {
      return res.status(404).json({ error: 'Gateway not found' });
    }

    res.json(gateway);
  } catch (error) {
    console.error('Error fetching TTN gateway:', error);
    res.status(500).json({ error: 'Failed to fetch gateway' });
  }
};

/**
 * Update a gateway's local name / description
 * Note: TTN gateway management requires separate gateway-level credentials.
 * This endpoint updates the local database record only.
 */
export const updateGateway = async (req: Request, res: Response) => {
  try {
    const { applicationId, gatewayId } = req.params;
    const { name, description } = req.body;

    if (!name) {
      return res.status(400).json({ error: 'name is required' });
    }

    const gateway = await TTNGateway.findOneAndUpdate(
      { gatewayId, applicationId, owner: req.user._id },
      { $set: { name, ...(description !== undefined ? { description } : {}) } },
      { returnDocument: 'after' }
    );

    if (!gateway) {
      return res.status(404).json({ error: 'Gateway not found' });
    }

    res.json(gateway);
  } catch (error) {
    console.error('Error updating TTN gateway:', error);
    res.status(500).json({ error: 'Failed to update gateway' });
  }
};

/**
 * Remove a gateway from the local database
 * Note: TTN gateway management requires separate gateway-level credentials.
 * This removes it from local tracking only; the gateway still exists on TTN.
 */
export const deleteGateway = async (req: Request, res: Response) => {
  try {
    const { applicationId, gatewayId } = req.params;

    const result = await TTNGateway.deleteOne({
      gatewayId,
      applicationId,
      owner: req.user._id,
    });

    if (result.deletedCount === 0) {
      return res.status(404).json({ error: 'Gateway not found' });
    }

    res.json({
      success: true,
      message: `Gateway "${gatewayId}" removed from local tracking. It still exists on TTN.`,
    });
  } catch (error) {
    console.error('Error deleting TTN gateway:', error);
    res.status(500).json({ error: 'Failed to delete gateway' });
  }
};

/**
 * Get unified logs (uplinks + downlinks merged by timestamp)
 */
export const getLogs = async (req: Request, res: Response) => {
  try {
    const { applicationId } = req.params;
    const {
      startDate,
      endDate,
      deviceId,
      gatewayId,
      eventType = 'all',
      limit = 100,
      offset = 0,
    } = req.query;

    const maxLimit = Math.min(Number(limit), 500);
    const skip = Number(offset);

    // Default to last 24 hours if no dates provided
    const now = new Date();
    const start = startDate ? new Date(startDate as string) : new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const end = endDate ? new Date(endDate as string) : now;

    const baseQuery: Record<string, unknown> = {
      applicationId,
      owner: req.user._id,
    };

    if (deviceId && deviceId !== 'all') {
      baseQuery.deviceId = deviceId as string;
    }

    let uplinkResults: Array<Record<string, unknown>> = [];
    let downlinkResults: Array<Record<string, unknown>> = [];
    let uplinkTotal = 0;
    let downlinkTotal = 0;

    if (eventType === 'all' || eventType === 'uplink') {
      const uplinkQuery = {
        ...baseQuery,
        receivedAt: { $gte: start, $lte: end },
      };
      if (gatewayId) {
        (uplinkQuery as Record<string, unknown>).gatewayId = gatewayId as string;
      }
      [uplinkResults, uplinkTotal] = await Promise.all([
        TTNUplink.find(uplinkQuery).sort({ receivedAt: -1 }).lean<Array<Record<string, unknown>>>(),
        TTNUplink.countDocuments(uplinkQuery),
      ]);
    }

    if (eventType === 'all' || eventType === 'downlink') {
      const downlinkQuery = {
        ...baseQuery,
        createdAt: { $gte: start, $lte: end },
      };
      [downlinkResults, downlinkTotal] = await Promise.all([
        TTNDownlink.find(downlinkQuery).sort({ createdAt: -1 }).lean<Array<Record<string, unknown>>>(),
        TTNDownlink.countDocuments(downlinkQuery),
      ]);
    }

    // Merge and sort by timestamp
    const merged = [
      ...uplinkResults.map((u) => ({
        ...u,
        _type: 'uplink' as const,
        _timestamp: (u.receivedAt as Date).toISOString(),
      })),
      ...downlinkResults.map((d) => ({
        ...d,
        _type: 'downlink' as const,
        _timestamp: (d.createdAt as Date).toISOString(),
      })),
    ].sort((a, b) => new Date(b._timestamp).getTime() - new Date(a._timestamp).getTime());

    const total = uplinkTotal + downlinkTotal;
    const paginated = merged.slice(skip, skip + maxLimit);

    res.json({
      logs: paginated,
      total,
      limit: maxLimit,
      offset: skip,
    });
  } catch (error) {
    console.error('Error fetching TTN logs:', error);
    res.status(500).json({ error: 'Failed to fetch logs' });
  }
};

/**
 * Convert base64 payload to uppercase hex with spaces
 */
function base64ToHex(b64: string): string {
  try {
    const buf = Buffer.from(b64, 'base64');
    return Array.from(buf)
      .map((b) => b.toString(16).padStart(2, '0').toUpperCase())
      .join(' ');
  } catch {
    return b64;
  }
}

/**
 * Convert base64 payload to printable ASCII (non-printable chars replaced with '.')
 */
function base64ToAscii(b64: string): string {
  try {
    const buf = Buffer.from(b64, 'base64');
    return Array.from(buf).map(b => b >= 32 && b <= 126 ? String.fromCharCode(b) : '.').join('');
  } catch {
    return b64;
  }
}

/**
 * Format timestamp as YYYY-MM-DD HH:mm:ss (UTC)
 */
function formatExportTimestamp(value: unknown): string {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value as string | number);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (num: number) => String(num).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

/**
 * Export logs as CSV or JSON
 */
export const exportLogs = async (req: Request, res: Response) => {
  try {
    const { applicationId } = req.params;
    const {
      startDate,
      endDate,
      deviceId,
      gatewayId,
      eventType = 'all',
      format = 'json',
    } = req.query;

    const MAX_EXPORT = 10000;

    const now = new Date();
    const start = startDate ? new Date(startDate as string) : new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const end = endDate ? new Date(endDate as string) : now;

    // Date range validation
    const RETENTION_MS = 31 * 24 * 60 * 60 * 1000;
    const RANGE_MS = end.getTime() - start.getTime();
    if (RANGE_MS > RETENTION_MS) {
      return res.status(400).json({ error: 'Date range cannot exceed 31 days' });
    }
    if (RANGE_MS < 0) {
      return res.status(400).json({ error: 'Start date must be before end date' });
    }
    const retentionCutoff = new Date(now.getTime() - RETENTION_MS);
    if (start < retentionCutoff) {
      return res.status(400).json({ error: 'Logs are only retained for the last 31 days' });
    }

    const baseQuery: Record<string, unknown> = {
      applicationId,
      owner: req.user._id,
    };

    if (deviceId && deviceId !== 'all') {
      baseQuery.deviceId = deviceId as string;
    }

    let uplinkResults: Array<Record<string, unknown>> = [];
    let downlinkResults: Array<Record<string, unknown>> = [];

    if (eventType === 'all' || eventType === 'uplink') {
      const uplinkQuery = {
        ...baseQuery,
        receivedAt: { $gte: start, $lte: end },
      };
      if (gatewayId) {
        (uplinkQuery as Record<string, unknown>).gatewayId = gatewayId as string;
      }
      uplinkResults = await TTNUplink.find(uplinkQuery)
        .sort({ receivedAt: -1 })
        .limit(MAX_EXPORT)
        .lean<Array<Record<string, unknown>>>();
    }

    if (eventType === 'all' || eventType === 'downlink') {
      const downlinkQuery = {
        ...baseQuery,
        createdAt: { $gte: start, $lte: end },
      };
      downlinkResults = await TTNDownlink.find(downlinkQuery)
        .sort({ createdAt: -1 })
        .limit(MAX_EXPORT)
        .lean<Array<Record<string, unknown>>>();
    }

    // TXT format — human-readable plain text
    if (format === 'txt') {
      // Build sorted entries with timestamps for chronological output
      type TxtEntry = { _type: 'uplink' | 'downlink'; _timestamp: Date; data: Record<string, unknown> };
      const merged: TxtEntry[] = [
        ...uplinkResults.map((u) => ({
          _type: 'uplink' as const,
          _timestamp: new Date(u.receivedAt as string),
          data: u,
        })),
        ...downlinkResults.map((d) => ({
          _type: 'downlink' as const,
          _timestamp: new Date(d.createdAt as string),
          data: d,
        })),
      ].sort((a, b) => a._timestamp.getTime() - b._timestamp.getTime());

      const lines: string[] = [];
      lines.push('=== TTN Logs Export ===');
      lines.push(`Application: ${applicationId}`);
      lines.push(`Period: ${formatExportTimestamp(start)} to ${formatExportTimestamp(end)}`);
      lines.push(`Exported: ${formatExportTimestamp(now)}`);
      lines.push(`Filters: Device=${deviceId || 'all'}, Gateway=${gatewayId || 'all'}, Type=${eventType}`);
      lines.push(`Total: ${merged.length} events`);
      lines.push('========================================');
      lines.push('');

      for (const entry of merged) {
        const ts = formatExportTimestamp(entry._timestamp);
        const d = entry.data;
        if (entry._type === 'uplink') {
          const hex = d.rawPayload ? base64ToHex(d.rawPayload as string) : '';
          const ascii = d.rawPayload ? base64ToAscii(d.rawPayload as string) : '';
          const freq = d.frequency ? `${(Number(d.frequency) / 1000000).toFixed(1)}` : '?';
          lines.push(`[${ts}] UPLINK | Device: ${d.deviceId} | Port: ${d.fPort ?? '-'} | Gateway: ${d.gatewayId || '-'}`);
          lines.push(`  RSSI: ${d.rssi ?? '?'} dBm | SNR: ${d.snr ?? '?'} dB | SF${d.spreadingFactor ?? '?'} | ${freq} MHz`);
          if (hex) lines.push(`  Payload (hex): ${hex}`);
          if (ascii) lines.push(`  Payload (ascii): ${ascii}`);
        } else {
          const hex = d.payload ? base64ToHex(d.payload as string) : '';
          const ascii = d.payload ? base64ToAscii(d.payload as string) : '';
          lines.push(`[${ts}] DOWNLINK | Device: ${d.deviceId} | Port: ${d.fPort ?? '-'} | Status: ${d.status || '-'}`);
          if (hex) lines.push(`  Payload (hex): ${hex}`);
          if (ascii) lines.push(`  Payload (ascii): ${ascii}`);
        }
        lines.push('');
      }

      res.setHeader('Content-Type', 'text/plain');
      res.setHeader('Content-Disposition', `attachment; filename="ttn-logs-${applicationId}-${Date.now()}.txt"`);
      return res.send(lines.join('\n'));
    }

    if (format === 'csv') {
      const csvEscape = (val: unknown): string => {
        const str = val == null ? '' : String(val);
        if (str.includes(',') || str.includes('"') || str.includes('\n')) {
          return `"${str.replace(/"/g, '""')}"`;
        }
        return str;
      };
      const csvTimestampText = (value: unknown): string => {
        const ts = formatExportTimestamp(value);
        // Keep timestamp as text for spreadsheet apps to avoid #### rendering.
        return ts ? `'${ts}` : '';
      };

      const header = 'Type,Timestamp,Device ID,fPort,Payload,RSSI,SNR,SF,Frequency,Gateway,Status';
      const rows: string[] = [];

      for (const u of uplinkResults) {
        rows.push([
          'uplink',
          csvEscape(csvTimestampText(u.receivedAt)),
          csvEscape(u.deviceId),
          csvEscape(u.fPort),
          csvEscape(u.rawPayload ? base64ToAscii(u.rawPayload as string) : ''),
          csvEscape(u.rssi),
          csvEscape(u.snr),
          csvEscape(u.spreadingFactor),
          csvEscape(u.frequency),
          csvEscape(u.gatewayId),
          '',
        ].join(','));
      }

      for (const d of downlinkResults) {
        rows.push([
          'downlink',
          csvEscape(csvTimestampText(d.createdAt)),
          csvEscape(d.deviceId),
          csvEscape(d.fPort),
          csvEscape(d.payload ? base64ToAscii(d.payload as string) : ''),
          '',
          '',
          '',
          '',
          '',
          csvEscape(d.status),
        ].join(','));
      }

      // Sort by timestamp descending
      const csv = header + '\n' + rows.join('\n');
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="ttn-logs-${applicationId}-${Date.now()}.csv"`);
      return res.send(csv);
    }

    // JSON format — add payloadText field (ASCII readable)
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="ttn-logs-${applicationId}-${Date.now()}.json"`);
    res.json({
      uplinks: uplinkResults.map((u) => ({
        ...u,
        receivedAt: formatExportTimestamp(u.receivedAt),
        payloadText: u.rawPayload ? base64ToAscii(u.rawPayload as string) : '',
      })),
      downlinks: downlinkResults.map((d) => ({
        ...d,
        createdAt: formatExportTimestamp(d.createdAt),
        sentAt: formatExportTimestamp(d.sentAt),
        acknowledgedAt: formatExportTimestamp(d.acknowledgedAt),
        payloadText: d.payload ? base64ToAscii(d.payload as string) : '',
      })),
      exportedAt: formatExportTimestamp(new Date()),
      applicationId,
    });
  } catch (error) {
    console.error('Error exporting TTN logs:', error);
    res.status(500).json({ error: 'Failed to export logs' });
  }
};

/**
 * Get aggregated gateway statistics
 */
export const getGatewayStats = async (req: Request, res: Response) => {
  try {
    const { applicationId } = req.params;

    const baseQuery = {
      applicationId,
      owner: req.user._id,
    };

    const gateways = await TTNGateway.find(baseQuery).sort({ 'metrics.totalUplinksSeen': -1 });

    const totalGateways = gateways.length;
    const onlineGateways = gateways.filter((gw) => gw.isOnline).length;
    const avgSignalQuality = gateways.length > 0
      ? {
          avgRssi: Math.round(gateways.reduce((sum, gw) => sum + gw.metrics.avgRssi, 0) / gateways.length * 10) / 10,
          avgSnr: Math.round(gateways.reduce((sum, gw) => sum + gw.metrics.avgSnr, 0) / gateways.length * 10) / 10,
        }
      : { avgRssi: 0, avgSnr: 0 };

    res.json({
      totalGateways,
      onlineGateways,
      avgSignalQuality,
      gateways,
    });
  } catch (error) {
    console.error('Error fetching TTN gateway stats:', error);
    res.status(500).json({ error: 'Failed to fetch gateway stats' });
  }
};

// ─── Frequency plan / band helpers ───────────────────────────────────────────

const REGION_FREQUENCY_PLAN: Record<string, string> = {
  eu1:  'EU_863_870_TTN',
  nam1: 'US_902_928_FSB_2',
  au1:  'AU_915_928_FSB_2',
};

const REGION_BAND_ID: Record<string, string> = {
  eu1:  'EU_863_870',
  nam1: 'US_902_928',
  au1:  'AU_915_928',
};

/** Normalise lorawan_phy_version to the identifier used in the TTN CSV format */
function normalisePhyVersion(raw: string | undefined): string {
  if (!raw) return 'RP002_V1_0_3';
  // Already in RP002 form
  if (raw.startsWith('RP002')) return raw;
  // Convert PHY_V1_0_X_REV_Y → keep as-is (TTN CSV accepts both)
  return raw;
}

function getDeviceAttribute(attributes: unknown, key: string): string {
  if (!attributes) return '';
  if (attributes instanceof Map) {
    const value = attributes.get(key);
    return value == null ? '' : String(value);
  }
  if (typeof attributes === 'object') {
    const value = (attributes as Record<string, unknown>)[key];
    return value == null ? '' : String(value);
  }
  return '';
}

/**
 * Export all devices for an application in TTN-compatible CSV/JSON/XLSX format.
 * GET /api/ttn/applications/:applicationId/devices/export?format=csv|json|xlsx&ids=id1,id2,...
 */
export const exportDevices = async (req: Request, res: Response) => {
  try {
    const { applicationId } = req.params;
    const format = ((req.query.format as string) || 'csv').toLowerCase();
    const idsParam = req.query.ids as string | undefined;

    const application = await TTNApplication.findOne({
      applicationId,
      owner: req.user._id,
    });

    if (!application) {
      return res.status(404).json({ error: 'Application not found' });
    }

    const filter: Record<string, unknown> = { applicationId, owner: req.user._id };
    if (idsParam) {
      const ids = idsParam.split(',').map((s) => s.trim()).filter(Boolean);
      if (ids.length > 0) filter.deviceId = { $in: ids };
    }

    const devices = await TTNDevice.find(filter).sort({ createdAt: 1 });

    const frequencyPlanId = REGION_FREQUENCY_PLAN[application.ttnRegion] ?? 'EU_863_870_TTN';
    const bandId = REGION_BAND_ID[application.ttnRegion] ?? 'EU_863_870';

    // TTN export fields
    const HEADERS = [
      'id', 'dev_eui', 'join_eui', 'name',
      'frequency_plan_id', 'lorawan_version', 'lorawan_phy_version',
      'app_key', 'brand_id', 'model_id',
      'hardware_version', 'firmware_version', 'band_id',
    ];

    const exportRows = devices.map((d) => ({
      id: d.deviceId,
      dev_eui: d.devEui,
      join_eui: d.joinEui ?? '',
      name: d.name,
      frequency_plan_id: frequencyPlanId,
      lorawan_version: d.lorawanVersion ?? 'MAC_V1_0_3',
      lorawan_phy_version: normalisePhyVersion(d.lorawanPhyVersion),
      app_key: '',          // never stored — fill in TTN console
      brand_id: getDeviceAttribute(d.attributes, 'brand_id') || getDeviceAttribute(d.attributes, 'brand'),
      model_id: getDeviceAttribute(d.attributes, 'model_id') || getDeviceAttribute(d.attributes, 'model'),
      hardware_version: getDeviceAttribute(d.attributes, 'hardware_version') || getDeviceAttribute(d.attributes, 'hardwareVersion'),
      firmware_version: getDeviceAttribute(d.attributes, 'firmware_version') || getDeviceAttribute(d.attributes, 'firmwareVersion'),
      band_id: bandId,
    }));

    if (format === 'json') {
      // TTN-compatible JSON array
      const jsonData = exportRows.map((row, idx) => ({
        ...row,
        description: devices[idx].description ?? '',
      }));

      res.setHeader('Content-Type', 'application/json');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="ttn-devices-${applicationId}-${Date.now()}.json"`
      );
      return res.json(jsonData);
    }

    if (format === 'xlsx' || format === 'excel') {
      const xlsxBuffer = await objectsToXlsx('ttn-devices', HEADERS, exportRows);

      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="ttn-devices-${applicationId}-${Date.now()}.xlsx"`
      );
      return res.send(xlsxBuffer);
    }

    // ── CSV (default) ─────────────────────────────────────────────────────────
    const escape = (v: string) => `"${(v ?? '').replace(/"/g, '""')}"`;

    const rows = exportRows.map((row) => [
      escape(row.id),
      escape(row.dev_eui),
      escape(row.join_eui),
      escape(row.name),
      escape(row.frequency_plan_id),
      escape(row.lorawan_version),
      escape(row.lorawan_phy_version),
      escape(row.app_key),
      escape(row.brand_id),
      escape(row.model_id),
      escape(row.hardware_version),
      escape(row.firmware_version),
      escape(row.band_id),
    ].join(','));

    const csv = [HEADERS.join(','), ...rows].join('\r\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="ttn-devices-${applicationId}-${Date.now()}.csv"`
    );
    return res.send(csv);
  } catch (error) {
    console.error('Error exporting TTN devices:', error);
    res.status(500).json({ error: 'Failed to export devices' });
  }
};
