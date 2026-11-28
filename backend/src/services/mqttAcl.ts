/**
 * MQTT authentication + ACL for the controllers/ namespace on the LOCAL Aedes broker.
 *
 * Scope is deliberately narrow so existing local devices keep working unchanged:
 *   - Clients without credentials ("anonymous") may still connect and use every topic
 *     EXCEPT the controllers/ namespace (cannot publish, subscribe or receive there).
 *   - A controller authenticates with username = clientId = its controllerId plus its own
 *     password; it may publish only controllers/{self}/state and subscribe/receive only
 *     controllers/{self}/cmd. It may not touch any other topic.
 *   - The backend's own publisher authenticates with an in-memory secret generated at
 *     process start; it may publish controllers/{id}/cmd (and all non-controller topics).
 *   - Controller-format client IDs and the internal client ID are reserved, so an
 *     anonymous client cannot hijack (kick) a controller's or the backend's session.
 *
 * HiveMQ / AWS IoT modes do NOT use this module: their ACLs are provisioned broker-side
 * (see docs/controllers-4g.md).
 */
import { CONTROLLER_ID_REGEX, commandTopic, isControllerNamespace, parseControllerTopic, stateTopic } from './controllerProtocol';
import { safeEqual } from './controllerCredentials';

export type MqttIdentity =
  | { kind: 'anonymous' }
  | { kind: 'internal' }
  | { kind: 'controller'; controllerId: string };

export interface ControllerAclOptions {
  internalClientId: string;
  internalUsername: string;
  internalPassword: string;
  /** Verify a controller's password against its stored hash. Must never throw. */
  verifyController: (controllerId: string, password: string) => Promise<boolean>;
}

// ─── Pure decisions ───────────────────────────────────────────────────────────

export function decidePublish(identity: MqttIdentity, topic: string): boolean {
  switch (identity.kind) {
    case 'controller':
      return topic === stateTopic(identity.controllerId);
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

type AuthError = Error & { returnCode: number };
const authError = (returnCode: 4 | 5, message: string): AuthError =>
  Object.assign(new Error(message), { returnCode });

let failureCount = 0;
let failureWindowStart = Date.now();
function logAuthFailure(reason: string): void {
  // Rate-limited; never logs usernames, passwords or client IDs.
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

  async function resolveIdentity(clientId: string, username: string | undefined, password: string | undefined): Promise<MqttIdentity | AuthError> {
    const wantsInternal = username === opts.internalUsername || clientId === opts.internalClientId;
    if (wantsInternal) {
      if (username !== opts.internalUsername || clientId !== opts.internalClientId ||
          typeof password !== 'string' || !safeEqual(password, opts.internalPassword)) {
        return authError(4, 'reserved client identity');
      }
      return { kind: 'internal' };
    }

    const wantsController = CONTROLLER_ID_REGEX.test(clientId) || (username !== undefined && CONTROLLER_ID_REGEX.test(username));
    if (wantsController) {
      if (username === undefined || username !== clientId || typeof password !== 'string') {
        return authError(4, 'controller identity requires matching username and client ID');
      }
      const ok = await opts.verifyController(username, password).catch(() => false);
      if (!ok) return authError(4, 'controller credentials rejected');
      return { kind: 'controller', controllerId: username };
    }

    // Unchanged legacy behaviour: any other client is accepted as anonymous.
    return { kind: 'anonymous' };
  }

  const authenticate = (
    client: any,
    username: string | undefined,
    password: Readonly<Buffer> | undefined,
    done: (error: AuthError | null, success: boolean | null) => void
  ) => {
    const pw = password ? Buffer.from(password).toString('utf8') : undefined;
    resolveIdentity(String(client?.id ?? ''), username, pw)
      .then((result) => {
        if (result instanceof Error) {
          logAuthFailure(result.message);
          done(result, false);
          return;
        }
        identities.set(client, result);
        done(null, true);
      })
      .catch(() => done(authError(5, 'authentication error'), false));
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
