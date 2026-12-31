/**
 * Lists manifold valves that are ON, longest first, and marks those that go OFF right after the
 * MAX_ON (4 hours) update. Run it BEFORE deploying. It only reads: no writes, no MQTT, no index build.
 *
 *   cd backend && npx ts-node scripts/listLongOnValves.ts
 *
 * Uses MONGODB_URI from the environment or backend/.env and never prints it. A read-only database user
 * is recommended.
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { listOnValves, ReadOnlyDb } from '../src/services/longOnValvesReport';

async function main() {
  dotenv.config({ quiet: true } as any);
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is not set');
  const conn = await mongoose.createConnection(uri, {
    autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 10_000, readPreference: 'secondaryPreferred',
  }).asPromise();
  try {
    const rows = await listOnValves(conn.db as unknown as ReadOnlyDb);
    const off = rows.filter((r) => r.goesOffAtUpdate);
    console.log(`Valves ON or possibly ON: ${rows.length}. Will be switched OFF right after the update: ${off.length}.`);
    console.table(rows.map((r) => ({
      manifold: r.manifold, name: r.manifoldName, valve: r.valveNumber, reported: r.reported,
      'confirmed by board': r.confirmedByBoard ? 'yes' : 'no',
      'ON since': r.onSince ? r.onSince.toISOString() : 'unknown', hours: r.hoursOn ?? 'unknown',
      'OFF at update': r.goesOffAtUpdate ? 'YES' : 'no',
    })));
  } finally {
    await conn.close();
  }
}

main().catch((err) => {
  // Driver messages can contain the server address: print only the kind of error.
  console.error(`Could not read the valves: ${err?.message === 'MONGODB_URI is not set' ? err.message : err?.name ?? 'error'}`);
  process.exitCode = 1;
});
