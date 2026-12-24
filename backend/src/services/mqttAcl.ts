/**
 * MQTT authentication + ACL for the LOCAL Aedes broker.
 *
 *   - Anonymous clients (no recognised identity) are REFUSED by default (anonymous: 'deny').
 *     Opt-in transition mode (anonymous: 'telemetry-only', MQTT_ALLOW_ANONYMOUS_TELEMETRY=true)
 *     lets them connect and publish legacy TELEMETRY only (devices/{x}/data|online|status,
 *     manifolds/{x}/status|online|ack, gsm/{x}/data|online|location). Even then they can never
 *     publish or subscribe to command topics (devices/{x}/control, manifolds/{x}/command) or
 *     anything in controllers/.
 *   - An ESP32 device (models/Device) authenticates with client ID = username = its deviceId
 *     (24 hex) and password = its apiKey. It may publish only devices/{self}/data|online|status|ack
 *     and the status/online/ack topics of manifolds linked to it (Manifold.esp32DeviceId), and
 *     subscribe/receive only devices/{self}/control and those manifolds' command + config topics.
 *   - A controller authenticates with username = clientId = its controllerId plus its own
 *     password; it may publish only controllers/{self}/state and controllers/{self}/ack
 *     (firmware v2 command acknowledgements) and subscribe/receive only
 *     controllers/{self}/cmd. It may not touch any other topic.
 *   - Optional: connections for which `requireAuthenticated(client)` is true (e.g. the public
 *     TLS listener) refuse anonymous clients entirely — controllers and the backend only.
 *   - The backend's own publisher authenticates with an in-memory secret generated at
 *     process start; it may publish controllers/{id}/cmd (and all non-controller topics).
 *   - Controller-format client IDs and the internal client ID are reserved, so an
 *     anonymous client cannot hijack (kick) a controller's or the backend's session.
 *
 * HiveMQ / AWS IoT modes do NOT use this module: their ACLs are provisioned broker-side
 * (see docs/controllers-4g.md).
 */
import { CONTROLLER_ID_REGEX, ackTopic, commandTopic, isControllerNamespace, parseControllerTopic, stateTopic } from './controllerProtocol';
import { safeEqual } from './controllerCredentials';
import type { AuthFailureReason } from './controllerPresence';

export type MqttIdentity =
  | { kind: 'anonymous' }
  | { kind: 'internal' }
  | { kind: 'controller'; controllerId: string }
  | { kind: 'device'; deviceId: string; manifoldIds: string[] };

/** ObjectId (24 hex) of a models/Device — the identity format reserved for ESP32 devices. */
export const DEVICE_ID_REGEX = /^[0-9a-f]{24}$/;

/** Result of checking an ESP32 device's apiKey. manifoldIds = manifolds this device drives. */
export type DeviceVerification = { ok: true; manifoldIds: string[] } | { ok: false };

/** 'deny' (default): anonymous clients are refused. 'telemetry-only': legacy telemetry publish only. */
export type AnonymousPolicy = 'deny' | 'telemetry-only';

/**
 * Result of checking a controller's password. A plain boolean is still accepted (false =
 * bad_credentials). deviceId is the controller's NetworkDevice id when the controller exists.
 */
export type ControllerVerification =
  | { ok: true; deviceId?: string }
  | { ok: false; reason: 'unknown_controller' | 'credentials_not_issued' | 'bad_credentials'; deviceId?: string };

/** Safe description of a refused controller login: a category only, never the password. */
export interface ControllerAuthFailure {
  controllerId: string;          // the claimed controller-format ID (may not exist)
  reason: AuthFailureReason;
  deviceId?: string;             // set only when the verifier found the controller
}

export interface ControllerAclOptions {
  internalClientId: string;
  internalUsername: string;
  internalPassword: string;
  /** Verify a controller's password against its stored hash. Must never throw. */
  verifyController: (controllerId: string, password: string) => Promise<boolean | ControllerVerification>;
  /** Called after a controller's credentials are accepted, before the session is registered. */
  onControllerAuthenticated?: (client: object, controllerId: string, deviceId?: string) => void;
  /** Called after a controller-format login is refused. Never receives the password. */
  onControllerAuthFailure?: (failure: ControllerAuthFailure) => void;
  /** When true for a client's connection, anonymous (legacy) clients are refused. */
  requireAuthenticated?: (client: any) => boolean;
  /** Verify an ESP32 device's apiKey. Must never throw. Absent = device identities are refused. */
  verifyDevice?: (deviceId: string, password: string) => Promise<DeviceVerification>;
  /** Anonymous clients. Default 'deny'. */
  anonymous?: AnonymousPolicy;
}

/** Legacy telemetry topics an anonymous client may publish in 'telemetry-only' mode. */
export function isLegacyTelemetryTopic(topic: string): boolean {
  const p = topic.split('/');
  if (p.length !== 3 || !p[1] || /[+#]/.test(p[1])) return false;
  if (p[0] === 'devices') return p[2] === 'data' || p[2] === 'online' || p[2] === 'status';
  if (p[0] === 'manifolds') return p[2] === 'status' || p[2] === 'online' || p[2] === 'ack';
  if (p[0] === 'gsm') return p[2] === 'data' || p[2] === 'online' || p[2] === 'location';
  return false;
}

function devicePublishAllowed(identity: { deviceId: string; manifoldIds: string[] }, topic: string): boolean {
  const p = topic.split('/');
  if (p.length !== 3) return false;
  // `ack`: acknowledgement of a devices/{self}/control command (services/deviceCommands.ts).
  if (p[0] === 'devices') return p[1] === identity.deviceId && (p[2] === 'data' || p[2] === 'online' || p[2] === 'status' || p[2] === 'ack');
  if (p[0] === 'manifolds') return identity.manifoldIds.includes(p[1]) && (p[2] === 'status' || p[2] === 'online' || p[2] === 'ack');
  return false;
}

/**
 * The only topics a device may subscribe to and receive: its own command topics —
 * devices/{self}/control, and manifolds/{m}/command (valve ON/OFF) + manifolds/{m}/config
 * (valve MODE / ALARM_CONFIG, controllers/valveController.ts) of the manifolds it drives.
 */
function deviceCommandTopic(identity: { deviceId: string; manifoldIds: string[] }, topic: string): boolean {
  if (topic === `devices/${identity.deviceId}/control`) return true;
  return identity.manifoldIds.some((m) => topic === `manifolds/${m}/command` || topic === `manifolds/${m}/config`);
}

// ─── Pure decisions ───────────────────────────────────────────────────────────

export function decidePublish(identity: MqttIdentity, topic: string, anonymous: AnonymousPolicy = 'deny'): boolean {
  switch (identity.kind) {
    case 'controller':
      return topic === stateTopic(identity.controllerId) || topic === ackTopic(identity.controllerId);
    case 'internal':
      if (!isControllerNamespace(topic)) return true;
      return parseControllerTopic(topic)?.kind === 'cmd';
    case 'device':
      return devicePublishAllowed(identity, topic);
    default:
      return anonymous === 'telemetry-only' && isLegacyTelemetryTopic(topic);
  }
}

export function decideSubscribe(identity: MqttIdentity, filter: string): boolean {
  switch (identity.kind) {
    case 'controller':
      return filter === commandTopic(identity.controllerId);
    case 'internal':
      return true;
    case 'device':
      return deviceCommandTopic(identity, filter);   // exact topics only, no wildcards
    default:
      return false;   // anonymous clients never subscribe (no command or telemetry snooping)
  }
}

export function decideForward(identity: MqttIdentity, topic: string): boolean {
  switch (identity.kind) {
    case 'controller': return topic === commandTopic(identity.controllerId);
    case 'internal': return true;
    case 'device': return deviceCommandTopic(identity, topic);
    default: return false;
  }
}

// ─── Aedes adapter ────────────────────────────────────────────────────────────

type AuthError = Error & { returnCode: number; reason: AuthFailureReason | 'reserved_identity' | 'anonymous_not_allowed' | 'device_credentials_rejected'; controllerId?: string; deviceId?: string };
const authError = (
  returnCode: 4 | 5, message: string, reason: AuthError['reason'], controllerId?: string, deviceId?: string,
): AuthError => Object.assign(new Error(message), { returnCode, reason, controllerId, deviceId });

let failureCount = 0;
let failureWindowStart = Date.now();
function logAuthFailure(reason: string): void {
  // Rate-limited; logs a fixed reason category only. Never usernames, passwords or client IDs.
  const now = Date.now();
  if (now - failureWindowStart > 60_000) { failureWindowStart = now; failureCount = 0; }
  failureCount += 1;
  if (failureCount <= 5) console.warn(`[MQTT ACL] Connection refused: ${reason}`);
  else if (failureCount === 6) console.warn('[MQTT ACL] Further refusals this minute suppressed');
}

export function createControllerAcl(opts: ControllerAclOptions) {
  const identities = new WeakMap<object, MqttIdentity>();
  const identityOf = (client: any): MqttIdentity =>
    (client && identities.get(client)) || { kind: 'anonymous' };

  async function resolveDetailed(
    clientId: string, username: string | undefined, password: string | undefined,
  ): Promise<{ identity: MqttIdentity; deviceId?: string } | AuthError> {
    const wantsInternal = username === opts.internalUsername || clientId === opts.internalClientId;
    if (wantsInternal) {
      if (username !== opts.internalUsername || clientId !== opts.internalClientId ||
          typeof password !== 'string' || !safeEqual(password, opts.internalPassword)) {
        return authError(4, 'reserved client identity', 'reserved_identity');
      }
      return { identity: { kind: 'internal' } };
    }

    const wantsController = CONTROLLER_ID_REGEX.test(clientId) || (username !== undefined && CONTROLLER_ID_REGEX.test(username));
    if (wantsController) {
      const claimed = CONTROLLER_ID_REGEX.test(clientId) ? clientId : (username as string);
      if (username === undefined || typeof password !== 'string') {
        return authError(4, 'controller identity requires matching username and client ID', 'missing_credentials', claimed);
      }
      if (username !== clientId) {
        return authError(4, 'controller identity requires matching username and client ID', 'identity_mismatch', claimed);
      }
      let verdict: ControllerVerification;
      try {
        const raw = await opts.verifyController(username, password);
        verdict = typeof raw === 'boolean' ? (raw ? { ok: true } : { ok: false, reason: 'bad_credentials' }) : raw;
      } catch {
        return authError(4, 'controller credentials rejected', 'internal_error', username); // fail closed
      }
      if (!verdict || verdict.ok !== true) {
        const reason = verdict && verdict.ok === false ? verdict.reason : 'internal_error';
        return authError(4, 'controller credentials rejected', reason, username, verdict?.deviceId);
      }
      return { identity: { kind: 'controller', controllerId: username }, deviceId: verdict.deviceId };
    }

    // ESP32 device: client ID = username = deviceId, password = apiKey. The device ID format is
    // reserved, so a client without valid credentials cannot take over (kick) a device's session.
    const wantsDevice = DEVICE_ID_REGEX.test(clientId) || (username !== undefined && DEVICE_ID_REGEX.test(username));
    if (wantsDevice) {
      if (!opts.verifyDevice || username === undefined || username !== clientId || typeof password !== 'string' || !password) {
        return authError(4, 'device credentials rejected', 'device_credentials_rejected');
      }
      let verdict: DeviceVerification;
      try { verdict = await opts.verifyDevice(username, password); } catch { verdict = { ok: false }; } // fail closed
      if (!verdict || verdict.ok !== true) return authError(4, 'device credentials rejected', 'device_credentials_rejected');
      return { identity: { kind: 'device', deviceId: username, manifoldIds: [...verdict.manifoldIds] } };
    }

    // Anything else is anonymous: refused unless the opt-in telemetry-only transition mode is on.
    if ((opts.anonymous ?? 'deny') === 'deny') {
      return authError(5, 'anonymous clients are not allowed', 'anonymous_not_allowed');
    }
    return { identity: { kind: 'anonymous' } };
  }

  async function resolveIdentity(clientId: string, username: string | undefined, password: string | undefined): Promise<MqttIdentity | AuthError> {
    const r = await resolveDetailed(clientId, username, password);
    return r instanceof Error ? r : r.identity;
  }

  const notify = (fn: () => void) => { try { fn(); } catch { /* presence hooks never affect authentication */ } };

  const authenticate = (
    client: any,
    username: string | undefined,
    password: Readonly<Buffer> | undefined,
    done: (error: AuthError | null, success: boolean | null) => void
  ) => {
    const pw = password ? Buffer.from(password).toString('utf8') : undefined;
    resolveDetailed(String(client?.id ?? ''), username, pw)
      .then((resolved) => {
        let result = resolved;
        if (!(result instanceof Error) && result.identity.kind === 'anonymous') {
          let restricted = false;
          try { restricted = !!opts.requireAuthenticated?.(client); } catch { restricted = true; } // fail closed
          if (restricted) result = authError(5, 'anonymous clients are not allowed on this listener', 'anonymous_not_allowed');
        }
        if (result instanceof Error) {
          logAuthFailure(result.reason);
          const { controllerId, reason, deviceId } = result;
          if (controllerId && reason !== 'reserved_identity' && reason !== 'anonymous_not_allowed' && reason !== 'device_credentials_rejected' && opts.onControllerAuthFailure) {
            const hook = opts.onControllerAuthFailure;
            notify(() => hook({ controllerId, reason, ...(deviceId ? { deviceId } : {}) }));
          }
          done(result, false);
          return;
        }
        identities.set(client, result.identity);
        const identity = result.identity;
        if (identity.kind === 'controller' && opts.onControllerAuthenticated) {
          const hook = opts.onControllerAuthenticated;
          notify(() => hook(client, identity.controllerId, result.deviceId));
        }
        done(null, true);
      })
      .catch(() => done(authError(5, 'authentication error', 'internal_error'), false));
  };

  const authorizePublish = (client: any, packet: { topic: string }, callback: (error?: Error | null) => void) => {
    if (!client) return callback(null); // broker-internal publish
    if (decidePublish(identityOf(client), packet.topic, opts.anonymous ?? 'deny')) return callback(null);
    callback(new Error('publish not authorized'));
  };

  const authorizeSubscribe = (client: any, subscription: { topic: string }, callback: (error: Error | null, subscription?: any) => void) => {
    if (decideSubscribe(identityOf(client), subscription.topic)) return callback(null, subscription);
    callback(null, null); // negated subscription (SUBACK failure)
  };

  const authorizeForward = (client: any, packet: { topic: string }) => {
    return decideForward(identityOf(client), packet.topic) ? packet : null;
  };

  return { authenticate, authorizePublish, authorizeSubscribe, authorizeForward, resolveIdentity, identityOf };
}

/** Install the ACL hooks on an Aedes instance. */
export function applyControllerAcl(aedes: any, acl: ReturnType<typeof createControllerAcl>): void {
  aedes.authenticate = acl.authenticate;
  aedes.authorizePublish = acl.authorizePublish;
  aedes.authorizeSubscribe = acl.authorizeSubscribe;
  aedes.authorizeForward = acl.authorizeForward;
}
