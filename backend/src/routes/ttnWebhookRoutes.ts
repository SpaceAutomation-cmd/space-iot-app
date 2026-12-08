/**
 * TTN Webhook Routes
 * Receives events from The Things Network via webhooks
 */

import crypto from 'crypto';
import express, { Request, Response } from 'express';
import { TTNUplink } from '../models/TTNUplink';
import { TTNDownlink } from '../models/TTNDownlink';
import { TTNDevice } from '../models/TTNDevice';
import { TTNApplication } from '../models/TTNApplication';
import { ttnService } from '../services/ttnService';

const router = express.Router();

/** Header the TTN webhook is configured to send: the application's webhook secret. */
export const WEBHOOK_SECRET_HEADER = 'x-webhook-secret';

/**
 * Constant-time comparison of a presented secret with the stored one. Both are hashed first, so the
 * comparison takes the same time whatever the lengths (timingSafeEqual needs equal-length input).
 */
export function webhookSecretMatches(presented: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(presented, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * Every webhook must prove it comes from The Things Network (audit P1-4). These routes have no JWT
 * (they are mounted before auth in server.ts), so the shared secret is the only credential:
 *   - no secret header                      → 401 WEBHOOK_SECRET_MISSING
 *   - unknown application or wrong secret   → 401 WEBHOOK_SECRET_INVALID (no hint which)
 *   - application has no secret configured  → 503 WEBHOOK_NOT_CONFIGURED (re-register the
 *                                             application to get one); nothing is accepted unsigned
 */
export const verifyWebhookSignature = async (req: Request, res: Response, next: express.NextFunction) => {
  const header = req.headers[WEBHOOK_SECRET_HEADER];
  const signature = typeof header === 'string' ? header.trim() : '';
  const applicationId = req.params.applicationId;

  if (!signature) {
    console.warn(`TTN Webhook: request for ${String(applicationId).slice(0, 64)} without ${WEBHOOK_SECRET_HEADER}; rejected`);
    return res.status(401).json({ error: 'Webhook secret required', code: 'WEBHOOK_SECRET_MISSING' });
  }

  try {
    const app = typeof applicationId === 'string' ? await TTNApplication.findOne({ applicationId }) : null;
    if (!app) {
      return res.status(401).json({ error: 'Invalid webhook signature', code: 'WEBHOOK_SECRET_INVALID' });
    }
    if (!app.webhookSecret) {
      console.warn(`TTN Webhook: application ${applicationId} has no webhook secret configured; rejected`);
      return res.status(503).json({
        error: 'Webhook not configured',
        message: 'This application has no webhook secret. Register the application again to generate one.',
        code: 'WEBHOOK_NOT_CONFIGURED',
      });
    }
    if (!webhookSecretMatches(signature, app.webhookSecret)) {
      console.warn(`TTN Webhook: invalid secret for application ${applicationId}`);
      return res.status(401).json({ error: 'Invalid webhook signature', code: 'WEBHOOK_SECRET_INVALID' });
    }
    next();
  } catch (error) {
    console.error('TTN Webhook signature verification error:', error);
    return res.status(500).json({ error: 'Signature verification failed' });
  }
};

/**
 * POST /api/ttn/webhook/:applicationId/uplink
 * Receives uplink messages from TTN
 */
router.post('/:applicationId/uplink', verifyWebhookSignature, async (req: Request, res: Response) => {
  const { applicationId } = req.params;

  try {
    console.log(`TTN Uplink received for application: ${applicationId}`);
    console.log('Payload:', JSON.stringify(req.body, null, 2));

    // Parse the uplink message
    const uplinkData = ttnService.parseUplinkMessage(req.body);

    // Find the application to get the owner
    const app = await TTNApplication.findOne({ applicationId });
    if (!app) {
      console.warn(`TTN Application ${applicationId} not found in database`);
      // Still store the uplink with a placeholder owner
      // In production, you might want to reject unknown applications
    }

    // Store the uplink in database
    const uplink = new TTNUplink({
      ...uplinkData,
      owner: app?.owner || null,
    });
    await uplink.save();

    // Update device with latest uplink data
    const existingDevice = await TTNDevice.findOne({ deviceId: uplinkData.deviceId, applicationId });
    const updateFields: Record<string, unknown> = {
      isOnline: true,
      lastSeen: uplinkData.receivedAt,
      devAddr: uplinkData.devAddr,
      lastUplink: {
        timestamp: uplinkData.receivedAt,
        fPort: uplinkData.fPort,
        fCnt: uplinkData.fCnt,
        payload: uplinkData.rawPayload,
        decodedPayload: uplinkData.decodedPayload,
        rssi: uplinkData.rssi,
        snr: uplinkData.snr,
        spreadingFactor: uplinkData.spreadingFactor,
        bandwidth: uplinkData.bandwidth,
        frequency: uplinkData.frequency,
        gatewayId: uplinkData.gatewayId,
      },
    };
    if (!existingDevice?.connectedSince) {
      updateFields.connectedSince = uplinkData.receivedAt;
    }
    await TTNDevice.findOneAndUpdate(
      { deviceId: uplinkData.deviceId, applicationId },
      {
        $set: updateFields,
        $inc: {
          'metrics.totalUplinks': 1,
        },
      },
      { upsert: false }
    );

    // Emit real-time update via Socket.io (will be connected in server.ts)
    const io = req.app.get('io');
    if (io) {
      io.to(`ttn-${applicationId}`).emit('ttnUplink', {
        deviceId: uplinkData.deviceId,
        applicationId,
        uplink: uplinkData,
        deviceUpdate: {
          isOnline: true,
          lastSeen: uplinkData.receivedAt instanceof Date
            ? uplinkData.receivedAt.toISOString()
            : new Date().toISOString(),
          connectedSince: existingDevice?.connectedSince
            ? existingDevice.connectedSince.toString()
            : null,
        },
        timestamp: new Date(),
      });
    }

    console.log(`Uplink stored for device ${uplinkData.deviceId}`);
    res.status(200).json({ success: true });
  } catch (error) {
    console.error('Error processing TTN uplink:', error);
    res.status(500).json({ error: 'Failed to process uplink' });
  }
});

/**
 * POST /api/ttn/webhook/:applicationId/join
 * Receives join accept events from TTN
 */
router.post('/:applicationId/join', verifyWebhookSignature, async (req: Request, res: Response) => {
  const { applicationId } = req.params;

  try {
    console.log(`TTN Join Accept received for application: ${applicationId}`);

    const endDeviceIds = req.body.end_device_ids;
    const deviceId = endDeviceIds.device_id;
    const devAddr = endDeviceIds.dev_addr;

    // Update device with new session info
    const existingDevice = await TTNDevice.findOne({ deviceId, applicationId });
    const joinedAt = new Date();
    const updateFields: Record<string, unknown> = {
      isOnline: true,
      lastSeen: joinedAt,
      devAddr,
    };
    if (!existingDevice?.connectedSince) {
      updateFields.connectedSince = joinedAt;
    }

    await TTNDevice.findOneAndUpdate(
      { deviceId, applicationId },
      {
        $set: updateFields,
      }
    );

    // Emit real-time update
    const io = req.app.get('io');
    if (io) {
      io.to(`ttn-${applicationId}`).emit('ttnDeviceJoin', {
        deviceId,
        applicationId,
        devAddr,
        connectedSince: joinedAt.toISOString(),
        wasOffline: !existingDevice?.isOnline,
        timestamp: joinedAt.toISOString(),
      });
    }

    res.status(200).json({ success: true });
  } catch (error) {
    console.error('Error processing TTN join:', error);
    res.status(500).json({ error: 'Failed to process join' });
  }
});

/**
 * POST /api/ttn/webhook/:applicationId/downlink/ack
 * Receives downlink acknowledgment events
 */
router.post('/:applicationId/downlink/ack', verifyWebhookSignature, async (req: Request, res: Response) => {
  const { applicationId } = req.params;

  try {
    console.log(`TTN Downlink ACK received for application: ${applicationId}`);

    const event = ttnService.parseDownlinkEvent(req.body, 'ack');

    // Update downlink status
    for (const correlationId of event.correlationIds) {
      await TTNDownlink.findOneAndUpdate(
        { correlationId },
        {
          $set: {
            status: 'ACKNOWLEDGED',
            acknowledgedAt: event.timestamp,
          },
        }
      );
    }

    // Emit real-time update
    const io = req.app.get('io');
    if (io) {
      io.to(`ttn-${applicationId}`).emit('ttnDownlinkAck', {
        deviceId: event.deviceId,
        applicationId,
        correlationIds: event.correlationIds,
        timestamp: event.timestamp,
      });
    }

    res.status(200).json({ success: true });
  } catch (error) {
    console.error('Error processing TTN downlink ACK:', error);
    res.status(500).json({ error: 'Failed to process downlink ACK' });
  }
});

/**
 * POST /api/ttn/webhook/:applicationId/downlink/sent
 * Receives downlink sent events
 */
router.post('/:applicationId/downlink/sent', verifyWebhookSignature, async (req: Request, res: Response) => {
  const { applicationId } = req.params;

  try {
    console.log(`TTN Downlink Sent received for application: ${applicationId}`);

    const event = ttnService.parseDownlinkEvent(req.body, 'sent');

    // Update downlink status
    for (const correlationId of event.correlationIds) {
      await TTNDownlink.findOneAndUpdate(
        { correlationId },
        {
          $set: {
            status: 'SENT',
            sentAt: event.timestamp,
          },
        }
      );
    }

    // Update device metrics
    await TTNDevice.findOneAndUpdate(
      { deviceId: event.deviceId, applicationId },
      {
        $inc: { 'metrics.totalDownlinks': 1 },
      }
    );

    // Emit real-time update
    const io = req.app.get('io');
    if (io) {
      io.to(`ttn-${applicationId}`).emit('ttnDownlinkSent', {
        deviceId: event.deviceId,
        applicationId,
        correlationIds: event.correlationIds,
        timestamp: event.timestamp,
      });
    }

    res.status(200).json({ success: true });
  } catch (error) {
    console.error('Error processing TTN downlink sent:', error);
    res.status(500).json({ error: 'Failed to process downlink sent' });
  }
});

/**
 * POST /api/ttn/webhook/:applicationId/downlink/failed
 * Receives downlink failed events
 */
router.post('/:applicationId/downlink/failed', verifyWebhookSignature, async (req: Request, res: Response) => {
  const { applicationId } = req.params;

  try {
    console.log(`TTN Downlink Failed received for application: ${applicationId}`);

    const event = ttnService.parseDownlinkEvent(req.body, 'failed');

    // Update downlink status
    for (const correlationId of event.correlationIds) {
      await TTNDownlink.findOneAndUpdate(
        { correlationId },
        {
          $set: {
            status: 'FAILED',
            failedAt: event.timestamp,
            failureReason: event.failureReason,
          },
        }
      );
    }

    // Emit real-time update
    const io = req.app.get('io');
    if (io) {
      io.to(`ttn-${applicationId}`).emit('ttnDownlinkFailed', {
        deviceId: event.deviceId,
        applicationId,
        correlationIds: event.correlationIds,
        failureReason: event.failureReason,
        timestamp: event.timestamp,
      });
    }

    res.status(200).json({ success: true });
  } catch (error) {
    console.error('Error processing TTN downlink failed:', error);
    res.status(500).json({ error: 'Failed to process downlink failed' });
  }
});

/**
 * POST /api/ttn/webhook/:applicationId/downlink/queued
 * Receives downlink queued events
 */
router.post('/:applicationId/downlink/queued', verifyWebhookSignature, async (req: Request, res: Response) => {
  const { applicationId } = req.params;

  try {
    console.log(`TTN Downlink Queued received for application: ${applicationId}`);

    const event = ttnService.parseDownlinkEvent(req.body, 'queued');

    // Update downlink status
    for (const correlationId of event.correlationIds) {
      await TTNDownlink.findOneAndUpdate(
        { correlationId },
        {
          $set: {
            status: 'SCHEDULED',
            scheduledAt: event.timestamp,
          },
        }
      );
    }

    // Emit real-time update
    const io = req.app.get('io');
    if (io) {
      io.to(`ttn-${applicationId}`).emit('ttnDownlinkQueued', {
        deviceId: event.deviceId,
        applicationId,
        correlationIds: event.correlationIds,
        timestamp: event.timestamp,
      });
    }

    res.status(200).json({ success: true });
  } catch (error) {
    console.error('Error processing TTN downlink queued:', error);
    res.status(500).json({ error: 'Failed to process downlink queued' });
  }
});

export default router;
