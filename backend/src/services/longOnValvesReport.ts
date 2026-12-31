/**
 * Read-only report for the MAX_ON update (N-01): which manifold valves are, or may be, ON, since when,
 * and which of them will be switched OFF as soon as the new server starts. Same rules as the sweep in
 * services/valveCommands.ts. Uses only `find` on the raw collections (no Mongoose model, no index build).
 */
import { MAX_VALVE_ON_MS, ValveOpState, knownOnSince, mayBeOn } from '../utils/valveOnTime';

/** Fields read from the `valves`, `manifolds` and `valvecommands` documents. */
interface Row {
  _id: unknown;
  manifoldId?: unknown;
  name?: string;
  valveNumber?: number;
  createdAt?: Date;
  operationalData?: ValveOpState;
}
/** The part of a MongoDB database this report uses. */
export interface ReadOnlyDb {
  collection(name: string): { find(filter: object, options?: object): { toArray(): Promise<Row[]> } };
}
export interface LongOnRow {
  manifold: string;
  manifoldName: string;
  valveNumber: number;
  reported: string;
  /** The board has reported ON / FAULT. false: ON was sent, but the board never confirmed anything. */
  confirmedByBoard: boolean;
  onSince: Date | null;
  hoursOn: number | null;
  goesOffAtUpdate: boolean;
}

export async function listOnValves(db: ReadOnlyDb, now = Date.now()): Promise<LongOnRow[]> {
  const valves = await db.collection('valves').find({
    $or: [{ 'operationalData.currentStatus': { $in: ['ON', 'FAULT'] } }, { 'operationalData.requestedStatus': 'ON' }],
  });
  const on = (await valves.toArray()).filter((v) => mayBeOn(v.operationalData));
  const manifolds = await db.collection('manifolds')
    .find({ _id: { $in: on.map((v) => v.manifoldId) } }, { projection: { manifoldId: 1, name: 1 } }).toArray();
  const byId = new Map(manifolds.map((m) => [String(m._id), m]));

  const rows: LongOnRow[] = [];
  for (const v of on) {
    const op = v.operationalData ?? {};
    const manifold = byId.get(String(v.manifoldId));
    if (!manifold) continue;   // orphaned record: the server has no board to send to
    let since = knownOnSince(op);
    if (since === undefined) {
      const [last] = await db.collection('valvecommands')
        .find({ valveId: v._id, action: 'ON', status: { $ne: 'FAILED' } }, { sort: { createdAt: -1 }, limit: 1 }).toArray();
      since = knownOnSince(op, last?.createdAt);
    }
    const autoOffAt = op.autoOffAt ? new Date(op.autoOffAt).getTime() : undefined;
    rows.push({
      manifold: String(manifold.manifoldId),
      manifoldName: manifold.name ?? '',
      valveNumber: v.valveNumber ?? 0,
      reported: op.currentStatus ?? '-',
      confirmedByBoard: op.currentStatus === 'ON' || op.currentStatus === 'FAULT',
      onSince: since === undefined ? null : new Date(since),
      hoursOn: since === undefined ? null : Math.round((now - since) / 360_000) / 10,
      goesOffAtUpdate: autoOffAt !== undefined ? autoOffAt <= now : since !== undefined && since + MAX_VALVE_ON_MS <= now,
    });
  }
  return rows.sort((a, b) => Number(b.goesOffAtUpdate) - Number(a.goesOffAtUpdate) || (b.hoursOn ?? 0) - (a.hoursOn ?? 0));
}
