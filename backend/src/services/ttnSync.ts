import { TTNApplication } from '../models/TTNApplication';
import { TTNDevice } from '../models/TTNDevice';
import { createTTNClient, TTNConfig, TTNService } from './ttnService';

/**
 * Periodic TTN device sync (every 5 minutes, started in server.ts).
 *
 * Each application gets its OWN client (audit SEC-03): the sync loop used to re-initialize the shared
 * ttnService singleton, so an API request running at the same moment could use the sync's
 * application and key, or the reverse. `clientFor` is injectable for tests.
 */
export async function syncAllTTNApplications(
  clientFor: (config: TTNConfig) => TTNService = createTTNClient,
): Promise<{ synced: string[]; failed: string[] }> {
  const synced: string[] = [];
  const failed: string[] = [];
  const apps = await TTNApplication.find({ isActive: true }).select('+apiKeyEncrypted');
  for (const app of apps as any[]) {
    const apiKey = app.getApiKey();
    if (!apiKey) continue;
    try {
      const client = clientFor({ region: app.ttnRegion, applicationId: app.applicationId, apiKey });
      const ttnDevices = await client.getDevices();
      for (const ttnDevice of ttnDevices) {
        await TTNDevice.findOneAndUpdate(
          { deviceId: ttnDevice.ids.device_id, applicationId: app.applicationId },
          {
            $set: {
              deviceId: ttnDevice.ids.device_id,
              applicationId: app.applicationId,
              owner: app.owner,
              name: ttnDevice.name || ttnDevice.ids.device_id,
              description: ttnDevice.description,
              devEui: ttnDevice.ids.dev_eui,
              joinEui: ttnDevice.ids.join_eui,
              devAddr: ttnDevice.ids.dev_addr,
              attributes: ttnDevice.attributes,
            },
          },
          { upsert: true }
        );
      }
      app.lastSync = new Date();
      await app.save();
      synced.push(app.applicationId);
      console.log(`[TTN Sync] ${app.applicationId}: ${ttnDevices.length} devices synced`);
    } catch (syncErr) {
      failed.push(app.applicationId);
      console.warn(`[TTN Sync] Error syncing ${app.applicationId}:`, syncErr);
    }
  }
  return { synced, failed };
}
