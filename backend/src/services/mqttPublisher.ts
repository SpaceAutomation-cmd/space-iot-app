/**
 * The MQTT publisher used by the command services (app 'mqttClient'). Commands are published at
 * QoS 0 / no retain and count as sent only when the client's callback fires.
 */

/** A publish whose callback never fires (wedged client) counts as failed after this long. */
export const PUBLISH_TIMEOUT_MS = 5_000;

export type Emit = (room: string, event: string, data: unknown) => void;

/** Shape of every MQTT publisher stored in app 'mqttClient' (mqtt.js client or the AWS wrapper). */
export interface MqttPublisher {
  publish: (topic: string, message: string, options?: any, callback?: (err?: Error) => void) => unknown;
  connected?: boolean | (() => boolean);
}

export function publisherConnected(client: MqttPublisher | null | undefined): boolean {
  if (!client) return false;
  const c = client.connected;
  if (typeof c === 'function') { try { return !!c(); } catch { return false; } }
  return c === undefined ? true : !!c;   // unknown → let the publish callback decide
}

/**
 * Publish at QoS 0 / no retain (as before: a stale command is never replayed after a reconnect) and
 * wait for the client's callback (or PUBLISH_TIMEOUT_MS). Never throws.
 */
export function publishAndConfirm(client: MqttPublisher | null | undefined, topic: string, message: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!client || !publisherConnected(client)) return Promise.resolve({ ok: false, reason: 'broker_disconnected' });
  return new Promise((resolve) => {
    let done = false;
    const finish = (r: { ok: true } | { ok: false; reason: string }) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    const timer = setTimeout(() => finish({ ok: false, reason: 'publish_timeout' }), PUBLISH_TIMEOUT_MS);
    try {
      client.publish(topic, message, { qos: 0, retain: false }, (err?: Error) => finish(err ? { ok: false, reason: 'publish_failed' } : { ok: true }));
    } catch {
      finish({ ok: false, reason: 'publish_failed' });
    }
  });
}
