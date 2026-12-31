/**
 * Lists manifold valves that are ON, longest first, and marks those that go OFF right after the
 * MAX_ON (4 hours) update. Valves with an unknown state are listed separately. Run it BEFORE deploying. It only reads: no writes, no MQTT, no index build.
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
    const { on, unknown, off } = await listOnValves(conn.db as unknown as ReadOnlyDb);
    const when = (d: Date | null) => (d ? d.toISOString() : '-');
    console.log(`\n1. ON or possibly ON: ${on.length}. Switched OFF right after the update: ${on.filter((r) => r.goesOffAtUpdate).length}.`);
    if (on.length) console.table(on.map((r) => ({
      manifold: r.manifold, name: r.manifoldName, valve: r.valveNumber, 'saved status': r.savedStatus,
      'confirmed by board': r.confirmedByBoard ? 'yes' : 'no', 'last ON command': when(r.lastOnCommand),
      'ON since': when(r.onSince), hours: r.hoursOn ?? 'unknown', 'OFF at update': r.goesOffAtUpdate ? 'YES' : 'no',
    })));
    console.log(`\n2. UNKNOWN: ${unknown.length}. The saved status is not proof. The update sends these nothing; check them on site.`);
    if (unknown.length) console.table(unknown.map((r) => ({
      manifold: r.manifold, name: r.manifoldName, valve: r.valveNumber, 'saved status': r.savedStatus,
      'last ON command': when(r.lastOnCommand), why: r.reason,
    })));
    console.log(`\n3. Reported OFF by the board after the last ON command: ${off}.`);
  } finally {
    await conn.close();
  }
}

main().catch((err) => {
  // Driver messages can contain the server address: print only the kind of error.
  console.error(`Could not read the valves: ${err?.message === 'MONGODB_URI is not set' ? err.message : err?.name ?? 'error'}`);
  process.exitCode = 1;
});
