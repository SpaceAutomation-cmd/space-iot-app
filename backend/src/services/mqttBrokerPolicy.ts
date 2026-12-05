/**
 * Local Aedes broker exposure and legacy-device login (security Phase 0, C2).
 *
 *   MQTT_BIND_HOST                  interface for the plaintext listener (default 127.0.0.1).
 *                                   Set 0.0.0.0 ONLY on a trusted LAN (bench ESP32s) or behind a firewall.
 *   MQTT_ALLOW_ANONYMOUS_TELEMETRY  exactly "true" = transition mode: credential-less legacy devices
 *                                   may connect and publish telemetry only (never commands).
 *                                   Anything else = anonymous clients refused (default).
 */
import mongoose from 'mongoose';
import { Device } from '../models/Device';
import { Manifold } from '../models/Manifold';
import { hashApiKey, verifyApiKey } from '../utils/apiKeys';
import type { AnonymousPolicy, DeviceVerification } from './mqttAcl';

const HOST_REGEX = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-fA-F:]+|[A-Za-z0-9.-]{1,253})$/;

export function mqttBindHost(env: NodeJS.ProcessEnv): string {
  const raw = env.MQTT_BIND_HOST?.trim();
  return raw && HOST_REGEX.test(raw) ? raw : '127.0.0.1';
}

/** Address the backend's own publisher uses to reach the local listener. */
export function internalBrokerHost(bindHost: string): string {
  return bindHost === '0.0.0.0' || bindHost === '::' ? '127.0.0.1' : bindHost;
}

export function mqttAnonymousPolicy(env: NodeJS.ProcessEnv): AnonymousPolicy {
  return env.MQTT_ALLOW_ANONYMOUS_TELEMETRY === 'true' ? 'telemetry-only' : 'deny';
}

/**
 * ESP32 device login: username = client ID = deviceId, password = the device's apiKey (issued once
 * by POST /api/devices/register). Returns the manifolds this device drives. Never throws.
 */
export async function verifyDeviceLogin(deviceId: string, password: string): Promise<DeviceVerification> {
  try {
    if (!mongoose.isValidObjectId(deviceId) || typeof password !== 'string' || !password) return { ok: false };
    const device = await Device.findById(deviceId).select('+apiKey');
    const verdict = verifyApiKey(password, (device as any)?.apiKey);
    if (!verdict) return { ok: false };
    // Pre-M4 plaintext key: upgrade to the hashed form on first successful login.
    if (verdict === 'legacy') await Device.updateOne({ _id: device!._id }, { $set: { apiKey: hashApiKey(password) } });
    const manifolds = await Manifold.find({ esp32DeviceId: device!._id }, { manifoldId: 1 });
    return { ok: true, manifoldIds: manifolds.map((m: any) => String(m.manifoldId)).filter(Boolean) };
  } catch {
    return { ok: false };
  }
}
