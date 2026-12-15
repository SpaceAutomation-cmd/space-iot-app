/**
 * Broker credential provisioning (audit H3): one interface for creating / revoking a device's own
 * MQTT username, password and topic ACL on an EXTERNAL broker (docs/controllers-4g.md).
 *
 *   BROKER_PROVISIONER=manual (default)  no network calls. provision() returns the exact username,
 *                                         topics and permissions an operator must create in the
 *                                         broker console (HiveMQ Cloud Access Management, or a
 *                                         Mosquitto password file / ACL file).
 *   BROKER_PROVISIONER=emqx              EMQX 5 REST API (built-in database authentication and
 *                                         authorization): EMQX_API_URL (https://host:18083),
 *                                         EMQX_API_KEY, EMQX_API_SECRET.
 *
 * The embedded broker (MQTT_MODE=local) needs none of this: it authenticates each device against
 * MongoDB itself (per-device passwords and ACL in server.ts).
 *
 * Secrets: the device password is passed through to the broker only; it is never logged or stored
 * here. API credentials come from the environment only.
 */

import { ackTopic, commandTopic, isControllerId, stateTopic } from './controllerProtocol';

export type MqttAction = 'publish' | 'subscribe';

export interface DeviceAclRule { topic: string; action: MqttAction | 'all'; permission: 'allow' | 'deny' }

export interface DeviceCredentials {
  /** MQTT username = client ID (one identity per device). */
  username: string;
  password: string;
  rules: DeviceAclRule[];
}

export interface ProvisionResult {
  provisioner: string;
  /** true when the broker was changed by this call; false when an operator must apply `manualSteps`. */
  applied: boolean;
  manualSteps?: string[];
}

export interface BrokerCredentialProvisioner {
  readonly name: string;
  provision(device: DeviceCredentials): Promise<ProvisionResult>;
  revoke(username: string): Promise<ProvisionResult>;
}

/** The ACL every 4G controller needs: its own topics only (services/controllerProtocol.ts). */
export function controllerAclRules(controllerId: string): DeviceAclRule[] {
  if (!isControllerId(controllerId)) throw new Error('invalid controller id');
  return [
    { topic: stateTopic(controllerId), action: 'publish', permission: 'allow' },
    { topic: ackTopic(controllerId), action: 'publish', permission: 'allow' },
    { topic: commandTopic(controllerId), action: 'subscribe', permission: 'allow' },
    { topic: '#', action: 'all', permission: 'deny' },
  ];
}

const USERNAME_REGEX = /^[A-Za-z0-9._:-]{1,128}$/;
function assertUsername(username: string) {
  if (!USERNAME_REGEX.test(username)) throw new Error('invalid MQTT username');
}

/** No network: describes what to create in the broker console. */
export class ManualProvisioner implements BrokerCredentialProvisioner {
  readonly name = 'manual';
  async provision(device: DeviceCredentials): Promise<ProvisionResult> {
    assertUsername(device.username);
    return {
      provisioner: this.name, applied: false,
      manualSteps: [
        `Create MQTT credentials: username "${device.username}" with the password shown once in the app.`,
        ...device.rules.map((r) => `${r.permission === 'allow' ? 'Allow' : 'Deny'} ${r.action === 'all' ? 'publish + subscribe' : r.action} on "${r.topic}"`),
      ],
    };
  }
  async revoke(username: string): Promise<ProvisionResult> {
    assertUsername(username);
    return { provisioner: this.name, applied: false, manualSteps: [`Delete MQTT credentials "${username}" (and its permissions) in the broker console.`] };
  }
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/** EMQX 5: built-in database authenticator + authorization source, over the management REST API. */
export class EmqxProvisioner implements BrokerCredentialProvisioner {
  readonly name = 'emqx';
  private readonly base: string;
  private readonly auth: string;

  constructor(opts: { apiUrl: string; apiKey: string; apiSecret: string }, private readonly fetcher: FetchLike = fetch as unknown as FetchLike) {
    if (!/^https:\/\//i.test(opts.apiUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i.test(opts.apiUrl)) {
      throw new Error('EMQX_API_URL must use https:// (http:// only for localhost)');
    }
    this.base = opts.apiUrl.replace(/\/+$/, '');
    this.auth = `Basic ${Buffer.from(`${opts.apiKey}:${opts.apiSecret}`).toString('base64')}`;
  }

  private async call(method: string, path: string, body?: unknown, okStatuses: number[] = []) {
    const res = await this.fetcher(`${this.base}${path}`, {
      method, headers: { Authorization: this.auth, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok && !okStatuses.includes(res.status)) throw new Error(`EMQX API ${method} ${path} failed with HTTP ${res.status}`);
    return res;
  }

  async provision(device: DeviceCredentials): Promise<ProvisionResult> {
    assertUsername(device.username);
    const user = encodeURIComponent(device.username);
    const authn = '/api/v5/authentication/password_based:built_in_database/users';
    // Create, or rotate the password of an existing user.
    const created = await this.call('POST', authn, { user_id: device.username, password: device.password, is_superuser: false }, [409]);
    if (created.status === 409) await this.call('PUT', `${authn}/${user}`, { password: device.password, is_superuser: false });
    const rules = device.rules.map((r) => ({ topic: r.topic, action: r.action, permission: r.permission }));
    const authz = '/api/v5/authorization/sources/built_in_database/rules/users';
    const added = await this.call('POST', authz, [{ username: device.username, rules }], [409]);
    if (added.status === 409) await this.call('PUT', `${authz}/${user}`, { username: device.username, rules });
    return { provisioner: this.name, applied: true };
  }

  async revoke(username: string): Promise<ProvisionResult> {
    assertUsername(username);
    const user = encodeURIComponent(username);
    await this.call('DELETE', `/api/v5/authentication/password_based:built_in_database/users/${user}`, undefined, [404]);
    await this.call('DELETE', `/api/v5/authorization/sources/built_in_database/rules/users/${user}`, undefined, [404]);
    return { provisioner: this.name, applied: true };
  }
}

/** The provisioner selected by BROKER_PROVISIONER (manual when unset or unknown). */
export function createBrokerProvisioner(env: NodeJS.ProcessEnv = process.env, fetcher?: FetchLike): BrokerCredentialProvisioner {
  const kind = String(env.BROKER_PROVISIONER ?? 'manual').trim().toLowerCase();
  if (kind === 'emqx') {
    const apiUrl = String(env.EMQX_API_URL ?? '').trim();
    const apiKey = String(env.EMQX_API_KEY ?? '');
    const apiSecret = String(env.EMQX_API_SECRET ?? '');
    if (!apiUrl || !apiKey || !apiSecret) {
      console.warn('[Broker provisioning] BROKER_PROVISIONER=emqx needs EMQX_API_URL / EMQX_API_KEY / EMQX_API_SECRET; using manual');
      return new ManualProvisioner();
    }
    return new EmqxProvisioner({ apiUrl, apiKey, apiSecret }, fetcher);
  }
  if (kind !== 'manual') console.warn(`[Broker provisioning] Unknown BROKER_PROVISIONER "${kind}"; using manual`);
  return new ManualProvisioner();
}
