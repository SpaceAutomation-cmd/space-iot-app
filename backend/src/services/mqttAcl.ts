/**
 * MQTT authentication + ACL for the controllers/ namespace on the LOCAL Aedes broker.
 *
 * Scope is deliberately narrow so existing local devices keep working unchanged:
 *   - Clients without credentials ("anonymous") may still connect and use every topic
 *     EXCEPT the controllers/ namespace (cannot publish, subscribe or receive there).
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
  | { kind: 'controller'; controllerId: string };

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
}

// ─── Pure decisions ───────────────────────────────────────────────────────────

export function decidePublish(identity: MqttIdentity, topic: string): boolean {
  switch (identity.kind) {
    case 'controller':
      return topic === stateTopic(identity.controllerId) || topic === ackTopic(identity.controllerId);
    case 'internal':
      if (!isControllerNamespace(topic)) return true;
      return parseControllerTopic(topic)?.kind === 'cmd';
    default:
      return !isControllerNamespace(topic);
  }
}

export function decideSubscribe(identity: MqttIdentity, filter: string): boolean {
  switch (identity.kind) {
    case 'controller':
      return filter === commandTopic(identity.controllerId);
    case 'internal':
      return true;
    default:
      // Explicit controller-namespace filters are refused. Broad wildcards ('#', '+/…') are
      // allowed for backward compatibility, but decideForward never delivers controller
      // messages to them.
      return !isControllerNamespace(filter);
  }
}

export function decideForward(identity: MqttIdentity, topic: string): boolean {
  if (identity.kind === 'controller') return topic === commandTopic(identity.controllerId);
  if (!isControllerNamespace(topic)) return true;
  return identity.kind === 'internal';
}

// ─── Aedes adapter ────────────────────────────────────────────────────────────

type AuthError = Error & { returnCode: number; reason: AuthFailureReason | 'reserved_identity' | 'anonymous_not_allowed'; controllerId?: string; deviceId?: string };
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

    // Unchanged legacy behaviour: any other client is accepted as anonymous.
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
          if (controllerId && reason !== 'reserved_identity' && reason !== 'anonymous_not_allowed' && opts.onControllerAuthFailure) {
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
    if (decidePublish(identityOf(client), packet.topic)) return callback(null);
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
