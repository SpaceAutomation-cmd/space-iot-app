/**
 * /devices as the one place to register and remove devices: PURE rules (no React, no fetch).
 *
 * Registration: one chooser lists every device category the user may register, each opening the
 * flow that already exists for it (no new endpoints):
 *   Wi-Fi / GSM / Bluetooth   AddDeviceModal          POST /api/network-devices       devices.<protocol>
 *   LoRaWAN end device        CreateDeviceModal (TTN) POST /api/ttn/…/devices         devices.lorawan (+ a TTN application)
 *   ESP32 SCADA board         AddEspWizard            /api/devices (pair / claim)     devices.esp32
 *   4G I/O controller         RegisterControllerModal POST /api/controllers           scada page + scada.controllers + control role
 *   Groundwater site          GroundSitesManagerDialog /api/ground-monitoring/sites  scada page + scada.ground_monitoring + site-manager role
 *   Valve manifold            /manifolds/create        POST /api/manifolds            (the Devices page opens the manifolds API)
 * The backend enforces every one of these again (page / module guards, role middleware, ownership).
 *
 * Deletion: what the backend allows, with the consequence spelled out for the confirmation dialog.
 * 4G controllers are deleted only by admin roles (DELETE /api/network-devices/:id refuses others).
 */
import { canDeleteControllers, canManageControllers } from './controllerRegistry';
import { canManageGroundSites } from './groundSites';

export type RegisterKind = 'wifi' | 'gsm' | 'bluetooth' | 'lorawan' | 'esp32' | 'controller' | 'ground_site' | 'manifold';
export type RegisterFlow = 'network' | 'ttn' | 'esp32' | 'controller' | 'ground' | 'link';

export interface RegisterOption {
  kind: RegisterKind;
  label: string;
  desc: string;
  group: 'Network devices' | 'SCADA & field assets';
  flow: RegisterFlow;
  /** false = shown but not selectable (e.g. no TTN application yet); `reason` says why. */
  available: boolean;
  reason: string | null;
  /** For `link` flows, and for unavailable options that have a fix elsewhere. */
  href: string | null;
}

export interface HubAccess {
  role: string | null | undefined;
  hasPage: (page: string) => boolean;
  hasModule: (key: string) => boolean;
  /** TTN applications the user owns (null = not loaded yet). */
  ttnApps: number | null;
}

/** Every category this user may register, in display order. Categories they may not use are omitted. */
export function registrationOptions(a: HubAccess): RegisterOption[] {
  const out: RegisterOption[] = [];
  const devices = a.hasPage('devices');
  const net = (kind: 'wifi' | 'gsm' | 'bluetooth', label: string, desc: string) => {
    if (devices && a.hasModule(`devices.${kind}`)) out.push({ kind, label, desc, group: 'Network devices', flow: 'network', available: true, reason: null, href: null });
  };
  net('wifi', 'Wi-Fi device', 'Sensor or gateway on a Wi-Fi network (MAC, IP, SSID)');
  net('gsm', 'GSM / cellular device', 'Cellular modem or tracker (IMEI, SIM, APN)');
  net('bluetooth', 'Bluetooth device', 'BLE sensor or beacon');
  if (devices && a.hasModule('devices.lorawan')) {
    const noApp = a.ttnApps === 0;
    out.push({
      kind: 'lorawan', label: 'LoRaWAN end device', desc: 'Registered on The Things Network (DevEUI, JoinEUI, AppKey)', group: 'Network devices', flow: 'ttn',
      available: a.ttnApps !== null && a.ttnApps > 0,
      reason: a.ttnApps === null ? 'Loading TTN applications…' : noApp ? 'Connect a TTN application first' : null,
      href: noApp ? '/ttn' : null,
    });
  }
  if (devices && a.hasModule('devices.esp32')) {
    out.push({ kind: 'esp32', label: 'ESP32 SCADA board', desc: 'Relay / input board, paired over its setup Wi-Fi', group: 'Network devices', flow: 'esp32', available: true, reason: null, href: null });
  }
  if (a.hasPage('scada') && a.hasModule('scada.controllers') && canManageControllers(a.role)) {
    out.push({ kind: 'controller', label: '4G I/O controller', desc: 'Cellular I/O controller with a project / site and channel map', group: 'SCADA & field assets', flow: 'controller', available: true, reason: null, href: null });
  }
  if (a.hasPage('scada') && a.hasModule('scada.ground_monitoring') && canManageGroundSites(a.role)) {
    out.push({ kind: 'ground_site', label: 'Groundwater site', desc: 'Well with a GLT500T level sensor (site id, location, owner)', group: 'SCADA & field assets', flow: 'ground', available: true, reason: null, href: null });
  }
  if (devices) {
    out.push({ kind: 'manifold', label: 'Valve manifold', desc: 'Manifold with its valves (opens the manifold builder)', group: 'SCADA & field assets', flow: 'link', available: true, reason: null, href: '/manifolds/create' });
  }
  return out;
}

// ─── Deletion ────────────────────────────────────────────────────────────────

export type DeleteKind = 'network' | 'controller' | 'esp32' | 'lorawan' | 'gateway';

export interface DeletePolicy {
  allowed: boolean;
  /** What happens, for the confirmation dialog. */
  consequence: string;
  confirmLabel: string;
}

export function deletePolicy(kind: DeleteKind, role: string | null | undefined): DeletePolicy {
  switch (kind) {
    case 'controller':
      return {
        allowed: canDeleteControllers(role),
        consequence: 'The controller record, its credentials and its broker login are removed. The device can no longer connect until it is registered again. Telemetry history is kept.',
        confirmLabel: 'Delete controller',
      };
    case 'lorawan':
      return {
        allowed: true,
        consequence: 'The end device is deleted from The Things Network and from SpaceIoT, together with its stored uplinks and downlinks. It must be registered again to rejoin.',
        confirmLabel: 'Delete device',
      };
    case 'esp32':
      return {
        allowed: true,
        consequence: 'The board is removed from your account. It stops being monitored and controlled here; pair it again to bring it back.',
        confirmLabel: 'Delete device',
      };
    case 'gateway':
      return {
        allowed: true,
        consequence: 'Only the local record is removed: the gateway still exists on TTN and reappears when it next forwards an uplink.',
        confirmLabel: 'Remove gateway',
      };
    default:
      return {
        allowed: true,
        consequence: 'The device and its configuration are removed from your account. This cannot be undone.',
        confirmLabel: 'Delete device',
      };
  }
}

// ─── Lists ───────────────────────────────────────────────────────────────────

/** 4G controllers are NetworkDevices too: listed in their own tab, never as plain GSM cards. */
export const isControllerDevice = (d: { controller?: { controllerId?: string } | null }): boolean => !!d.controller?.controllerId;

/** API error body → one short, safe message (no HTML; bounded length). */
export function apiErrorMessage(body: unknown, fallback: string): string {
  const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const raw = typeof b.message === 'string' ? b.message : typeof b.error === 'string' ? b.error : '';
  const clean = raw.replace(/[<>]/g, '').trim();
  return clean ? clean.slice(0, 200) : fallback;
}
