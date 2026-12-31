/**
 * What the embedded Aedes broker does when its listener fails (audit L2).
 *
 * EADDRINUSE used to make the backend connect to "whatever is on that port" as an anonymous,
 * plaintext MQTT client and treat it as its own broker: any local process holding the port could
 * then feed the backend telemetry and receive its device commands. Now the backend fails closed: it
 * logs a clear error, keeps HTTP serving, marks MQTT unavailable (/api/health shows
 * mqttConnected=false) and never connects to the foreign process.
 */
export interface MqttListenErrorDeps {
  port: number | string;
  setPresenceSupported: (supported: boolean) => void;
  disableBroker: () => void;
  log?: (message: string) => void;
}

export type MqttListenOutcome = 'disabled-port-in-use' | 'error';

export function handleMqttListenError(err: NodeJS.ErrnoException, deps: MqttListenErrorDeps): MqttListenOutcome {
  const log = deps.log ?? ((m: string) => console.error(m));
  if (err.code === 'EADDRINUSE') {
    deps.setPresenceSupported(false);
    deps.disableBroker();
    log(
      `[MQTT] Port ${deps.port} is already in use. The embedded broker is DISABLED and the backend will ` +
      'NOT connect to the process holding that port (fail closed). Stop the other process (often an ' +
      'older backend instance or a local mosquitto) or set MQTT_PORT to a free port, then restart.'
    );
    return 'disabled-port-in-use';
  }
  log(`[MQTT] Server error: ${err.message}`);
  return 'error';
}
