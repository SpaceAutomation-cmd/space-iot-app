import type { ConsoleWidget } from '@/store/slices/consoleSlice';
import { API_ENDPOINTS } from '@/lib/config';
import { serverReason } from '@/lib/valveStatus';
import { apiFetch } from '@/lib/apiFetch';

/**
 * Sends a control command for a widget based on its onPress configuration.
 * Handles mqtt, ttn-downlink, and valve API types.
 * Throws on API error so callers can display feedback.
 */
export async function sendWidgetControl(
  widget: ConsoleWidget,
  value: number | boolean,
  /** Valve widgets: what to send. ON needs the time the user chose. */
  valve: { action: 'ON'; durationSec: number } | { action: 'OFF' } = { action: 'OFF' }
): Promise<void> {
  const op = widget.onPress;
  if (!op || op.apiType === 'none') return;

  // apiFetch adds the Authorization header (and refreshes an expired session once).
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };

  if (op.apiType === 'mqtt' && op.mqttDeviceId) {
    const res = await apiFetch(API_ENDPOINTS.DEVICE_CONTROL(op.mqttDeviceId), {
      method: 'POST',
      headers,
      body: JSON.stringify({ value }),
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => `HTTP ${res.status}`);
      throw new Error(`MQTT command failed: ${msg}`);
    }
    return;
  }

  if (op.apiType === 'ttn-downlink' && op.ttnAppId && op.ttnDeviceId) {
    // Clamp value to valid single-byte range (0-255) before btoa encoding
    const byteVal = Math.max(0, Math.min(255, Math.round(Number(value))));
    const payload = btoa(String.fromCharCode(byteVal));
    const res = await apiFetch(
      API_ENDPOINTS.TTN_SEND_DOWNLINK(op.ttnAppId, op.ttnDeviceId),
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ fPort: op.fPort ?? 1, payload }),
      }
    );
    if (!res.ok) {
      const msg = await res.text().catch(() => `HTTP ${res.status}`);
      throw new Error(`TTN downlink failed: ${msg}`);
    }
    return;
  }

  if (op.apiType === 'valve' && op.valveId) {
    const res = await apiFetch(API_ENDPOINTS.VALVE_COMMAND(op.valveId), {
      method: 'POST',
      headers,
      body: JSON.stringify(valve.action === 'ON' ? { action: 'ON', duration: valve.durationSec } : { action: 'OFF' }),
    });
    if (!res.ok) throw new Error(await serverReason(res, 'Valve command failed'));
  }
}
