/**
 * Opt-in subscription to 4G controller state topics on EXTERNAL brokers.
 *
 * In cloud (HiveMQ/external) and AWS IoT modes — and in the local-mode fallback where the
 * backend connects to a foreign broker — the backend subscribes to controllers/+/state ONLY
 * when CONTROLLER_MQTT_SUBSCRIBE is exactly "true". Default: no subscription, so deploying
 * this code changes nothing on production brokers until explicitly enabled.
 *
 * The local in-process Aedes broker does not use a subscription (the backend observes
 * publishes directly), so it is unaffected by this flag.
 *
 * Independent of CONTROLLER_COMMANDS_ENABLED: enabling subscriptions never enables commands.
 * A refusal or error is logged and never propagated, so it cannot crash startup.
 */
import { CONTROLLER_TOPIC_PREFIX } from './controllerProtocol';

export const CONTROLLER_STATE_TOPIC_FILTER = `${CONTROLLER_TOPIC_PREFIX}/+/state`;
/** Firmware v2 command acknowledgements. Optional: without it commands still confirm via telemetry. */
export const CONTROLLER_ACK_TOPIC_FILTER = `${CONTROLLER_TOPIC_PREFIX}/+/ack`;

export const controllerSubscriptionEnabled = (): boolean => process.env.CONTROLLER_MQTT_SUBSCRIBE === 'true';

export type ControllerSubscriptionResult = 'disabled' | 'subscribed' | 'failed';

/**
 * Attempt the controller state subscription through `subscribe` if (and only if) enabled.
 * Never throws — synchronous throws, rejections and broker refusals all resolve to 'failed'.
 */
export async function subscribeControllerState(
  subscribe: (filter: string) => Promise<unknown> | unknown,
  context: string
): Promise<ControllerSubscriptionResult> {
  if (!controllerSubscriptionEnabled()) return 'disabled';
  try {
    await subscribe(CONTROLLER_STATE_TOPIC_FILTER);
    console.log(`[Controllers] Subscribed to ${CONTROLLER_STATE_TOPIC_FILTER} (${context})`);
    // ACKs are best-effort: a broker policy that lacks controllers/+/ack only loses ACKNOWLEDGED/
    // REJECTED states; commands still confirm or time out from telemetry.
    try {
      await subscribe(CONTROLLER_ACK_TOPIC_FILTER);
      console.log(`[Controllers] Subscribed to ${CONTROLLER_ACK_TOPIC_FILTER} (${context})`);
    } catch (err) {
      console.warn(
        `[Controllers] Command-ACK subscription refused or failed (${context}); commands will confirm via telemetry only:`,
        err instanceof Error ? err.message : String(err)
      );
    }
    return 'subscribed';
  } catch (err) {
    console.warn(
      `[Controllers] Controller state subscription refused or failed (${context}); ` +
      'legacy device topics are unaffected. Check broker permissions:',
      err instanceof Error ? err.message : String(err)
    );
    return 'failed';
  }
}

interface MqttJsLikeClient {
  subscribe: (
    topic: string,
    opts: { qos: 0 | 1 | 2 },
    callback: (err: Error | null | undefined, granted?: Array<{ topic: string; qos: number }>) => void
  ) => unknown;
}

/**
 * Adapter for mqtt.js clients. MQTT 3.1.1 brokers refuse a subscription by returning
 * SUBACK code 0x80 (granted qos 128) rather than an error — treat that as a failure.
 */
export function mqttJsSubscriber(client: MqttJsLikeClient) {
  return (filter: string) => new Promise<void>((resolve, reject) => {
    client.subscribe(filter, { qos: 1 }, (err, granted) => {
      if (err) return reject(err);
      if (!granted || granted.length === 0 || granted.some((g) => g.qos === 128)) {
        return reject(new Error('subscription refused by broker (SUBACK 0x80)'));
      }
      resolve();
    });
  });
}
