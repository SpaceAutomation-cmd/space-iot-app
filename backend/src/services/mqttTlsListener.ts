/**
 * Optional TLS listener for the LOCAL Aedes broker — the secure path for 4G controllers to reach
 * a self-hosted SpaceIoT backend (with full MQTT connection presence) over the public internet.
 *
 * OFF unless MQTT_TLS_PORT, MQTT_TLS_CERT_PATH and MQTT_TLS_KEY_PATH are all set. The plain
 * listener (MQTT_PORT, default 1883) is unchanged and must stay private (LAN/dev only).
 *
 * On this listener anonymous clients are refused: only authenticated controllers (and the
 * backend's own internal client) may connect. Per-topic ACLs are identical to the plain listener.
 * Exposing this port publicly (firewall / cloud TCP proxy) is a deployment decision — see
 * docs/controllers-4g.md "Network and deployment".
 */
import fs from 'fs';
import tls from 'tls';

export type MqttTlsConfig =
  | { enabled: false }
  | { enabled: true; port: number; certPath: string; keyPath: string }
  | { enabled: false; error: string };

/** Pure: read and validate the TLS listener settings. Never throws; never returns key material. */
export function readMqttTlsConfig(env: NodeJS.ProcessEnv): MqttTlsConfig {
  const port = env.MQTT_TLS_PORT?.trim();
  const certPath = env.MQTT_TLS_CERT_PATH?.trim();
  const keyPath = env.MQTT_TLS_KEY_PATH?.trim();
  if (!port && !certPath && !keyPath) return { enabled: false };
  if (!port || !certPath || !keyPath) {
    return { enabled: false, error: 'MQTT_TLS_PORT, MQTT_TLS_CERT_PATH and MQTT_TLS_KEY_PATH must all be set to enable the MQTT TLS listener' };
  }
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return { enabled: false, error: 'MQTT_TLS_PORT must be an integer 1–65535' };
  if (env.MQTT_PORT && Number(env.MQTT_PORT) === n) return { enabled: false, error: 'MQTT_TLS_PORT must differ from MQTT_PORT' };
  return { enabled: true, port: n, certPath, keyPath };
}

/**
 * Start the TLS listener. Sockets accepted here are added to `restrictedSockets` so the ACL can
 * refuse anonymous clients on them. Returns null (and logs) if the certificate cannot be loaded.
 */
export function startMqttTlsListener(
  handle: (socket: tls.TLSSocket) => void,
  cfg: Extract<MqttTlsConfig, { enabled: true }>,
  restrictedSockets: WeakSet<object>,
): tls.Server | null {
  let cert: Buffer, key: Buffer;
  try {
    cert = fs.readFileSync(cfg.certPath);
    key = fs.readFileSync(cfg.keyPath);
  } catch (err) {
    console.error('[MQTT TLS] Certificate or key could not be read; TLS listener NOT started:', (err as NodeJS.ErrnoException).code ?? 'read error');
    return null;
  }
  const server = tls.createServer({ cert, key, minVersion: 'TLSv1.2' }, (socket) => {
    restrictedSockets.add(socket);
    socket.on('error', () => undefined); // handshake / reset errors are per-connection
    handle(socket);
  });
  server.on('tlsClientError', () => undefined);
  server.on('error', (err: NodeJS.ErrnoException) => console.error(`[MQTT TLS] Listener error (${err.code ?? 'unknown'}); controllers cannot connect over TLS`));
  server.listen(cfg.port, '0.0.0.0', () => console.log(`MQTT TLS listener (controllers only) on port ${cfg.port}`));
  return server;
}
