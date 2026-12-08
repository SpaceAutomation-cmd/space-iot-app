/**
 * Warnings for the two server-wide 4G controller switches (audit P1-7). The backend reports them as
 * read-only booleans (GET /api/health, GET /api/controllers, GET /api/controllers/:id); the SCADA
 * controller screens explain them in a non-blocking banner (ControllerConfigBanner). A flag that was
 * not reported (null) never produces a warning.
 */

export interface ControllerFlagInput {
  controllerMqttSubscribe: boolean | null;
  controllerCommandsEnabled: boolean | null;
}

export interface ControllerConfigWarning {
  key: 'subscribe' | 'commands';
  title: string;
  text: string;
}

export const SUBSCRIBE_OFF_WARNING: ControllerConfigWarning = {
  key: 'subscribe',
  title: 'Controller telemetry is not reaching this server',
  text:
    'The backend is not subscribed to controller MQTT topics (CONTROLLER_MQTT_SUBSCRIBE is off), so every ' +
    'controller is shown as offline even when it is connected. Ask an administrator to enable it in the ' +
    'backend environment.',
};

export const COMMANDS_OFF_WARNING: ControllerConfigWarning = {
  key: 'commands',
  title: 'Output commands are disabled on this server',
  text:
    'CONTROLLER_COMMANDS_ENABLED is off, so output on/off commands are refused. Monitoring still works.',
};

export function controllerConfigWarnings(flags: ControllerFlagInput): ControllerConfigWarning[] {
  const out: ControllerConfigWarning[] = [];
  if (flags.controllerMqttSubscribe === false) out.push(SUBSCRIBE_OFF_WARNING);
  if (flags.controllerCommandsEnabled === false) out.push(COMMANDS_OFF_WARNING);
  return out;
}
